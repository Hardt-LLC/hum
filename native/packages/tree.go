package packages

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"
	"syscall"
)

func exists(root *os.Root, name string) (bool, error) {
	_, err := root.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// Open and keep a handle to each directory before descending. Do not accept
// even in-project symlinks, including a link swapped in during the lookup.
func openDir(root *os.Root, name string) (*os.Root, error) {
	before, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, fmt.Errorf("Expected directory, not a link: %s", path.Join(root.Name(), name))
	}
	d, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := d.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		d.Close()
		return nil, fmt.Errorf("Directory changed: %s", path.Join(root.Name(), name))
	}
	return d, nil
}
func openDirs(root *os.Root, dir string) (*os.Root, error) {
	var child *os.Root
	for component := range strings.SplitSeq(dir, "/") {
		next, err := openDir(root, component)
		if child != nil {
			child.Close()
		}
		if err != nil {
			return nil, err
		}
		child = next
		root = child
	}
	return child, nil
}
func readRegular(root *os.Root, name string, limit int64) ([]byte, error) {
	dir, base := path.Split(name)
	if dir != "" {
		child, err := openDirs(root, strings.TrimSuffix(dir, "/"))
		if err != nil {
			return nil, err
		}
		defer child.Close()
		root = child
	}
	before, err := root.Lstat(base)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, fmt.Errorf("Expected regular file: %s", name)
	}
	f, err := root.OpenFile(base, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !stat.Mode().IsRegular() || !os.SameFile(before, stat) || stat.Size() > limit {
		return nil, fmt.Errorf("Invalid or oversized file: %s", name)
	}
	return readLimited(f, limit, name)
}
func readLimited(r io.Reader, limit int64, name string) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("Exceeds package limits: %s", name)
	}
	return b, err
}
func writeNew(root *os.Root, name string, data []byte) error {
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0666)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Close())
}

func localFiles(src *os.Root, retiring bool) ([]string, error) {
	var files []string
	total := int64(0)
	entries := 0
	var visit func(*os.Root, string) error
	visit = func(d *os.Root, prefix string) error {
		if retiring {
			if err := syscall.Access(d.Name(), 3); err != nil {
				return err
			}
		} // W_OK | X_OK
		f, err := d.Open(".")
		if err != nil {
			return err
		}
		defer f.Close()
		count := 0
		for {
			batch, err := f.ReadDir(32)
			if err != nil && !errors.Is(err, io.EOF) {
				return err
			}
			for _, entry := range batch {
				name := entry.Name()
				p := prefix + name
				count++
				entries++
				if entries > 2*maxFiles || !safePath(p) {
					return fmt.Errorf("Unsafe or oversized source tree: %s", src.Name())
				}
				if entry.IsDir() && identifierRE.MatchString(name) {
					sub, err := openDir(d, name)
					if err != nil {
						return err
					}
					err = visit(sub, p+"/")
					sub.Close()
					if err != nil {
						return err
					}
					continue
				}
				if !entry.Type().IsRegular() || !validModule(p) {
					return fmt.Errorf("Expected a regular Rattle module: %s", p)
				}
				st, err := d.Lstat(name)
				if err != nil {
					return err
				}
				total += st.Size()
				if !st.Mode().IsRegular() || len(files) >= maxFiles || st.Size() > mib || total > maxBytes {
					return fmt.Errorf("Package exceeds source limits: %s", src.Name())
				}
				files = append(files, p)
			}
			if errors.Is(err, io.EOF) {
				break
			}
		}
		if count == 0 {
			return fmt.Errorf("Empty source directory: %s", d.Name())
		}
		return nil
	}
	if err := visit(src, ""); err != nil {
		return nil, err
	}
	slices.Sort(files)
	return files, nil
}
func sameFiles(paths []string, hashes map[string]string, name string) error {
	if len(paths) == len(hashes) {
		ok := true
		for _, p := range paths {
			if _, has := hashes[p]; !has {
				ok = false
				break
			}
		}
		if ok {
			return nil
		}
	}
	return fmt.Errorf("Source file set changed: %s", name)
}
func generatedBuild(name string) string {
	return fmt.Sprintf("load(\"@rattle//bazel:rules.bzl\", \"rattle_library\")\n\nrattle_library(\n    name = \"%s\",\n    const_eval = True,\n    deps = [\"//lib/hum\", \"@rattle//library/std\"],\n)\n", name)
}
func verifyPackage(parent *os.Root, base string, p pin, retiring bool) error {
	d, err := openDir(parent, base)
	if err != nil {
		return err
	}
	defer d.Close()
	if retiring {
		if err := syscall.Access(d.Name(), 3); err != nil {
			return err
		}
	}
	f, err := d.Open(".")
	if err != nil {
		return err
	}
	names, err := f.Readdirnames(3)
	f.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if len(names) != 2 || !slices.Contains(names, "src") || !slices.Contains(names, "BUILD.bazel") {
		return fmt.Errorf("Unexpected package contents: %s", d.Name())
	}
	b, err := readRegular(d, "BUILD.bazel", 4096)
	if err != nil {
		return err
	}
	if !bytes.Equal(b, []byte(generatedBuild(p.Name))) {
		return fmt.Errorf("Generated BUILD.bazel changed: %s", d.Name())
	}
	src, err := openDir(d, "src")
	if err != nil {
		return err
	}
	defer src.Close()
	paths, err := localFiles(src, retiring)
	if err != nil {
		return err
	}
	if err := sameFiles(paths, p.Files, p.Name); err != nil {
		return err
	}
	for _, file := range paths {
		b, err := readRegular(src, file, mib)
		if err != nil {
			return err
		}
		if digest(b) != p.Files[file] {
			return fmt.Errorf("Integrity mismatch: %s", path.Join(src.Name(), file))
		}
	}
	return nil
}
