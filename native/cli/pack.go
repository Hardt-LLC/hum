package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"

	"hum/preview"
)

func pack(dest string) error {
	if strings.HasPrefix(dest, "-") {
		return errors.New("expected a new deployment archive filename")
	}
	err := newArchive(dest, func(out io.Writer) error {
		return checkedBuild(true, runBazel, func(source string) error {
			app, _, err := openCheckedApp(source)
			if err != nil {
				return err
			}
			defer app.Close()
			if err := probeNative(source, "command"); err != nil {
				return err
			}
			_, scriptErr := os.Lstat("host/preview.sh")
			_, moduleErr := os.Lstat("native/preview")
			if !errors.Is(scriptErr, fs.ErrNotExist) || !errors.Is(moduleErr, fs.ErrNotExist) {
				self, err := os.Executable()
				if err != nil {
					return err
				}
				if err := preview.CheckLocalPackage(app, filepath.Join(filepath.Dir(self), "hum-sqlite")); err != nil {
					return err
				}
			}
			return deploymentTar(out, os.Getenv("HUM_LOCAL_RATTLE"), app)
		})
	})
	if err == nil {
		_, err = fmt.Fprintln(os.Stdout, dest)
	}
	return err
}

// Publish a closed, complete archive. Link is atomic and, unlike rename,
// never replaces a file or dangling symlink created while the build ran.
func newArchive(dest string, write func(io.Writer) error) error {
	name, err := destinationPath(dest)
	if err != nil {
		return err
	}
	r, err := physicalDir(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer r.Close()
	leaf := filepath.Base(name)
	if _, err := r.Lstat(leaf); !errors.Is(err, fs.ErrNotExist) {
		if err == nil {
			return fmt.Errorf("deployment archive already exists: %s", dest)
		}
		return err
	}
	tmp := ".hum-pack-" + rand.Text()
	f, err := r.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(tmp)
	if err := errors.Join(write(f), f.Close()); err != nil {
		return err
	}
	return r.Link(tmp, leaf)
}

// The only project inputs are the newly checked app and the project LICENSE.
// The license tree is taken from the same trusted toolchain as the build,
// never from an old package or a project-wide walk.
func deploymentTar(out io.Writer, rattle string, app *os.File) error {
	project, err := os.OpenRoot(".")
	if err != nil {
		return err
	}
	defer project.Close()
	upstream, err := physicalDir(filepath.Dir(rattle))
	if err != nil {
		return err
	}
	defer upstream.Close()
	notices, err := physicalDir(filepath.Join(rattle, "build/notices"))
	if err != nil {
		return err
	}
	defer notices.Close()
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)
	var manifest bytes.Buffer
	add := func(name string, file *os.File, mode int64) error {
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("expected nonempty regular deployment input: %s", name)
		}
		if name == "LICENSE" && info.Sys().(*syscall.Stat_t).Nlink != 1 {
			return errors.New("project LICENSE must not be a hard link")
		}
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: info.Size()}); err != nil {
			return err
		}
		h := sha256.New()
		if _, err := io.Copy(io.MultiWriter(tw, h), file); err != nil {
			return err
		}
		fmt.Fprintf(&manifest, "%x  %s\n", h.Sum(nil), name)
		return nil
	}
	license := func(r *os.Root, path, name string) error {
		f, err := regular(r, path)
		if err != nil {
			return err
		}
		defer f.Close()
		return add(name, f, 0644)
	}
	if err := add("app", app, 0755); err != nil {
		return err
	}
	if err := license(project, "LICENSE", "LICENSE"); err != nil {
		return err
	}
	const prefix = "licenses/rattle/"
	for _, path := range []string{"LICENSE", "NOTICE"} {
		if err := license(upstream, path, prefix+path); err != nil {
			return err
		}
	}
	var hasIndex bool
	err = fs.WalkDir(notices.FS(), ".", func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e.IsDir() {
			return nil
		}
		if !e.Type().IsRegular() || strings.Contains(path, "\\") || strings.IndexFunc(path, unicode.IsControl) >= 0 {
			return fmt.Errorf("unexpected runtime notice entry: %q", path)
		}
		if path == "README.md" {
			hasIndex = true
		}
		return license(notices, path, prefix+"notices/"+path)
	})
	if err != nil {
		return err
	}
	if !hasIndex {
		return errors.New("restore HUM_LOCAL_RATTLE/build/notices/README.md before packing")
	}
	if err := tw.WriteHeader(&tar.Header{Name: "SHA256SUMS", Mode: 0644, Size: int64(manifest.Len())}); err != nil {
		return err
	}
	if _, err := manifest.WriteTo(tw); err != nil {
		return err
	}
	return errors.Join(tw.Close(), gz.Close())
}
