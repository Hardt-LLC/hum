package main

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
)

var variants = []string{"server", "sql", "api", "jobs", "triage", "relay", "oncall", "roster", "fieldnotes"}

func newProject(tools string, args []string) error {
	if slices.Equal(args, []string{"--list"}) || slices.Equal(args, []string{"--native", "--list"}) {
		fmt.Println("--native (counter), optionally with --" + strings.Join(variants, ", --"))
		return nil
	}
	if len(args) < 1 {
		return errors.New("usage: hum new [--native] [--STARTER] [--dry-run] NAME, or hum new --list")
	}
	name := args[len(args)-1]
	var native, dry bool
	archive := "hum-native"
	for _, arg := range args[:len(args)-1] {
		switch {
		case arg == "--native" && !native:
			native = true
		case arg == "--dry-run" && !dry:
			dry = true
		case archive == "hum-native" && strings.HasPrefix(arg, "--") && slices.Contains(variants, arg[2:]):
			archive += "-" + arg[2:]
		default:
			return fmt.Errorf("invalid or repeated starter option: %s", arg)
		}
	}
	if strings.HasPrefix(name, "-") {
		return errors.New("expected a destination name")
	}
	dir, err := physicalDir(filepath.Join(tools, "starters"))
	if err != nil {
		return err
	}
	defer dir.Close()
	f, err := regular(dir, archive+".tar.gz")
	if err != nil {
		return err
	}
	defer f.Close()
	return createProject(name, dry, f, os.Stdout)
}

func destinationPath(dest string) (string, error) {
	// Leading ../ is useful when creating a sibling. Never clean a sequence
	// such as symlink/../project into a different physical destination.
	rel := strings.TrimPrefix(dest, "/")
	for strings.HasPrefix(rel, "../") {
		rel = rel[3:]
	}
	if dest == "" || filepath.Base(dest) == "." || filepath.Base(dest) == ".." || strings.HasSuffix(dest, "/") || slices.Contains(strings.Split(rel, "/"), "..") || strings.IndexFunc(dest, unicode.IsControl) >= 0 {
		return "", errors.New("invalid destination name")
	}
	if !filepath.IsAbs(dest) {
		cwd, err := physicalCWD()
		if err != nil {
			return "", err
		}
		dest = filepath.Join(cwd, dest)
	}
	return dest, nil
}

func createProject(dest string, dry bool, source io.Reader, out io.Writer) error {
	return createConfigured(dest, dry, source, out, nil)
}

func createConfigured(dest string, dry bool, source io.Reader, out io.Writer, finish func(*os.Root) error) error {
	dest, err := destinationPath(dest)
	if err != nil {
		return err
	}
	parent, err := physicalDir(filepath.Dir(dest))
	if err != nil {
		return err
	}
	defer parent.Close()
	leaf := filepath.Base(dest)
	if dry {
		if _, err := parent.Lstat(leaf); !errors.Is(err, fs.ErrNotExist) {
			if err != nil {
				return err
			}
			return fs.ErrExist
		}
		return unpack(nil, source, out)
	}
	if err := parent.Mkdir(leaf, 0700); err != nil {
		return err
	}
	r, err := childDir(parent, leaf, false)
	if err != nil {
		return err
	}
	defer r.Close()
	err = unpack(r, source, nil)
	if err == nil && finish != nil {
		err = finish(r)
	}
	if err != nil {
		// Never recursively remove a replacement at the original pathname.
		entries, readErr := fs.ReadDir(r.FS(), ".")
		if readErr == nil {
			for _, e := range entries {
				if removeErr := r.RemoveAll(e.Name()); removeErr != nil {
					return errors.Join(err, removeErr)
				}
			}
		}
		current, stErr := parent.Lstat(leaf)
		opened, rootErr := r.Stat(".")
		if stErr == nil && rootErr == nil && os.SameFile(current, opened) {
			err = errors.Join(err, parent.Remove(leaf))
		}
		return err
	}
	_, err = fmt.Fprintln(out, "Created", dest)
	return err
}

// Links are installed last: no archive member is ever opened through a link.
// Validate the same member graph in preview mode without creating a directory.
func unpack(root *os.Root, source io.Reader, preview io.Writer) error {
	return readStarter(root, source, preview, nil)
}

// Visits are for read-only inspection. A visitor may leave a member unread;
// tar.Next skips it. Don't act on the result until the whole archive validates.
func readStarter(root *os.Root, source io.Reader, preview io.Writer, visit func(string, io.Reader) error) error {
	z, err := gzip.NewReader(source)
	if err != nil {
		return err
	}
	defer z.Close()
	const maxBytes = 64 << 20
	r := &io.LimitedReader{R: z, N: maxBytes + 1}
	t := tar.NewReader(r)
	kinds := make(map[string]byte)
	links := make(map[string]string)
	var fileBytes int64
	for n := 0; ; n++ {
		h, err := t.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if n >= 4096 {
			return errors.New("too many starter members")
		}
		name := strings.TrimPrefix(h.Name, "./")
		if h.Typeflag == tar.TypeDir {
			name = strings.TrimSuffix(name, "/")
			if h.Name == "./" || h.Name == "." {
				continue
			}
		}
		if name == "." || !fs.ValidPath(name) || len(name) > 1024 || strings.Contains(name, "\\") || strings.Count(name, "/") > 32 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return fmt.Errorf("unsafe starter path: %q", h.Name)
		}
		if _, ok := kinds[name]; ok {
			return fmt.Errorf("duplicate starter member: %s", name)
		}
		if root != nil {
			if err := root.MkdirAll(path.Dir(name), 0755); err != nil {
				return err
			}
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if root != nil {
				if err := root.MkdirAll(name, 0755); err != nil {
					return err
				}
			}
		case tar.TypeReg:
			if h.Size < 0 || h.Size > maxBytes-fileBytes {
				return errors.New("oversized starter files")
			}
			fileBytes += h.Size
			if visit != nil {
				if err := visit(name, t); err != nil {
					return err
				}
			}
			if root != nil {
				mode := fs.FileMode(0644)
				if h.Mode&0111 != 0 {
					mode = 0755
				}
				f, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
				if err != nil {
					return err
				}
				_, err = io.CopyN(f, t, h.Size)
				if err = errors.Join(err, f.Close()); err != nil {
					return err
				}
			}
		case tar.TypeSymlink:
			if (name != "app/src/app.css" && name != "app/src/app.js") || h.Linkname != "../"+path.Base(name) {
				return fmt.Errorf("unexpected starter link: %s", name)
			}
			links[name] = h.Linkname
		default:
			return fmt.Errorf("unsupported starter member: %s", name)
		}
		kinds[name] = h.Typeflag
		if preview != nil {
			if _, err := fmt.Fprintln(preview, name); err != nil {
				return err
			}
		}
	}
	// tar stops at its end markers, before gzip validates the checksum. Only
	// zero block padding may follow those markers in the decompressed stream.
	var buf [8192]byte
	for {
		n, err := r.Read(buf[:])
		for _, b := range buf[:n] {
			if b != 0 {
				return errors.New("unexpected data after starter archive")
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if r.N <= 0 || len(kinds) == 0 {
		return errors.New("oversized or empty starter archive")
	}
	for name, kind := range kinds {
		for p := path.Dir(name); p != "."; p = path.Dir(p) {
			if k, ok := kinds[p]; ok && k != tar.TypeDir {
				return fmt.Errorf("invalid starter parent: %s", p)
			}
		}
		if kind == tar.TypeSymlink && kinds["app/"+path.Base(name)] != tar.TypeReg {
			return fmt.Errorf("missing starter asset: %s", name)
		}
	}
	if root != nil {
		for name, target := range links {
			if err := root.Symlink(target, name); err != nil {
				return err
			}
		}
	}
	return nil
}
