// Package toolchain installs the pinned public Rattle toolchain without running it.
package toolchain

import (
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

const (
	installName = "rattle-3237c1496"
	receipt     = ".hum-image-digest"
	build       = "rattle/rattle/build/"
)

func supported() error {
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		return fmt.Errorf("the prebuilt Rattle toolchain requires Linux/amd64 (this host: %s/%s)", runtime.GOOS, runtime.GOARCH)
	}
	return nil
}

// Run accepts the arguments following `hum toolchain`.
func Run(args []string) error {
	if len(args) != 1 || (args[0] != "install" && args[0] != "status") {
		return errors.New("usage: hum toolchain install | status")
	}
	if err := supported(); err != nil {
		return err
	}
	var base string
	if args[0] == "status" {
		r, err := OpenInstall()
		if err != nil {
			return fmt.Errorf("toolchain unavailable: %w (install with 'hum toolchain install')", err)
		}
		base = r.Name()
		r.Close()
	} else {
		p, err := parent(true)
		if err != nil {
			return err
		}
		defer p.Close()
		if err := install(p); err != nil {
			return err
		}
		base = filepath.Join(p.Name(), installName)
	}
	fmt.Printf("Rattle toolchain installed: %s\nInstallation path: %s\n", manifestDigest, base)
	return nil
}

// OpenInstall returns a checked, confined installation root, without changing
// the filesystem or contacting the registry. The caller must close it.
func OpenInstall() (*os.Root, error) {
	if err := supported(); err != nil {
		return nil, err
	}
	p, err := parent(false)
	if err != nil {
		return nil, err
	}
	defer p.Close()
	return installed(p)
}

func owned(s os.FileInfo) bool {
	st, ok := s.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Geteuid())
}

func parent(create bool) (*os.Root, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(home) {
		return nil, errors.New("HOME must be absolute")
	}
	r, err := os.OpenRoot(home)
	if err != nil {
		return nil, err
	}
	s, err := r.Stat(".")
	if err != nil {
		r.Close()
		return nil, err
	}
	if !owned(s) || s.Mode().Perm()&0022 != 0 {
		r.Close()
		return nil, fmt.Errorf("unsafe home directory %s (must be user-owned and not writable by others)", home)
	}
	for _, name := range []string{".local", "share", "hum"} {
		if create {
			err = r.Mkdir(name, 0700)
			if errors.Is(err, fs.ErrExist) {
				err = nil
			}
		}
		var next *os.Root
		if err == nil {
			next, err = openDir(r, name, false)
		}
		r.Close()
		if err != nil {
			return nil, err
		}
		r = next
	}
	return r, nil
}

func openDir(p *os.Root, name string, private bool) (*os.Root, error) {
	s, err := p.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !s.IsDir() {
		return nil, fmt.Errorf("refusing non-directory %s/%s", p.Name(), name)
	}
	r, err := p.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	current, err := r.Stat(".")
	if err != nil {
		r.Close()
		return nil, err
	}
	mask := fs.FileMode(0022)
	if private {
		mask = 0077
	}
	if !os.SameFile(s, current) || !owned(current) || current.Mode().Perm()&mask != 0 {
		r.Close()
		return nil, fmt.Errorf("unsafe ownership or permissions on %s/%s", p.Name(), name)
	}
	return r, nil
}

func install(p *os.Root) error {
	if _, err := p.Lstat(installName); err == nil {
		r, err := installed(p)
		if err != nil {
			return fmt.Errorf("refusing to overwrite existing installation: %w", err)
		}
		return r.Close()
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	stage := ".rattle-" + rand.Text()
	if err := p.Mkdir(stage, 0700); err != nil {
		return err
	}
	published := false
	defer func() {
		if !published {
			p.RemoveAll(stage)
		}
	}()
	r, err := openDir(p, stage, true)
	if err != nil {
		return err
	}
	defer r.Close()
	fmt.Fprintln(os.Stderr, "Downloading pinned Rattle toolchain (~992 MB; allow 5 GiB of free space)…")
	if err := download(&extractor{root: r}); err != nil {
		return err
	}
	if err := checkFiles(r); err != nil {
		return err
	}
	if err := r.WriteFile(receipt, []byte(manifestDigest+"\n"), 0600); err != nil {
		return err
	}
	if err := publish(p, stage, installName); err != nil {
		return err
	}
	published = true
	return nil
}

func installed(p *os.Root) (*os.Root, error) {
	r, err := openDir(p, installName, true)
	if err != nil {
		return nil, err
	}
	if err = regular(r, receipt, false, int64(len(manifestDigest)+1)); err == nil {
		var b []byte
		b, err = r.ReadFile(receipt)
		if err == nil && string(b) != manifestDigest+"\n" {
			err = errors.New("unrecognized Rattle installation receipt")
		}
	}
	if err == nil {
		err = checkFiles(r)
	}
	if err != nil {
		r.Close()
		return nil, err
	}
	return r, nil
}

// Layer authentication covers all contents at installation. Offline status
// checks availability of the executables, notices and all 38 proof tarballs;
// it is not an expensive rehash of the entire installation.
func checkFiles(r *os.Root) error {
	for _, n := range []string{"rattle/LICENSE", "rattle/NOTICE", "rattle/rattle/MODULE.bazel", "licenses/bazel/LICENSE", "licenses/runtime/upstream/LICENSE", "licenses/runtime/upstream/NOTICE", build + "notices/README.md", build + "notices/rattle/bootstrap/LICENSE-MUSL", build + "notices/rattle/bootstrap/LICENSE-LIBUNWIND"} {
		if err := regular(r, n, false, 0); err != nil {
			return err
		}
	}
	if err := regular(r, "bin/bazel", true, 77022209); err != nil {
		return err
	}
	if err := regular(r, build+"rattle", true, 111869920); err != nil {
		return err
	}
	const sums = build + "SHA256SUMS"
	if err := regular(r, sums, false, 5507); err != nil {
		return err
	}
	b, err := r.ReadFile(sums)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(b)) != "b3eda7c53fd62dc94449b871e6e7c48b2d0d2f13679627e059af72a15c68c362" {
		return fmt.Errorf("%w: %s", errIntegrity, sums)
	}
	// Exactly the pinned GNU sha256sum file; no names from untrusted input.
	for line := range strings.Lines(string(b)) {
		_, n, _ := strings.Cut(strings.TrimSuffix(line, "\n"), "  ")
		if strings.HasPrefix(n, "checked/") {
			if err := regular(r, build+n, false, 0); err != nil {
				return err
			}
		}
	}
	return nil
}

func regular(r *os.Root, n string, exec bool, size int64) error {
	s, err := r.Lstat(n)
	if err != nil {
		return err
	}
	if !s.Mode().IsRegular() || s.Size() == 0 || (exec && s.Mode().Perm()&0100 == 0) || (size != 0 && s.Size() != size) {
		return fmt.Errorf("invalid installed file %q", n)
	}
	return nil
}
