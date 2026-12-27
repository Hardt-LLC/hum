package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"hum/preview"
	"hum/sqlite"
)

func init() { starterCommand = runStarter }

// Don't replace a configured service, explicit builder or managed installation
// (including a broken one) with an anonymous, disposable session.
func unconfigured() bool {
	for _, item := range os.Environ() {
		if strings.HasPrefix(item, "HUM_") && !strings.HasPrefix(item, "HUM_CLI=") && item != "HUM_BUILD_MODE=auto" {
			return false
		}
	}
	if home := os.Getenv("HOME"); home != "" {
		_, err := os.Lstat(filepath.Join(home, ".local/share/hum/rattle-3237c1496"))
		return errors.Is(err, fs.ErrNotExist)
	}
	return true
}

func sameFile(dir *os.Root, name string, source io.Reader, size int64, buf []byte) bool {
	f, err := regular(dir, name)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() != size {
		return false
	}
	want, got := sha256.New(), sha256.New()
	if _, err := io.CopyBuffer(want, source, buf); err != nil {
		return false
	}
	n, err := io.CopyBuffer(got, io.LimitReader(f, size+1), buf)
	return err == nil && n == size && slices.Equal(got.Sum(nil), want.Sum(nil))
}

// Compare to the exact archive from which the publisher built the worker,
// never a project-supplied fingerprint or cached executable. Check membership
// too: an added library, lock file or build rule must force a real build.
func matchesStarter(name string) bool {
	dir, err := os.OpenRoot(".")
	if err != nil {
		return false
	}
	defer dir.Close()
	file, err := bundle.Open("bundle/hum-" + name + ".tar.gz")
	if err != nil {
		return false
	}
	defer file.Close()
	z, err := gzip.NewReader(file)
	if err != nil {
		return false
	}
	defer z.Close()
	r := tar.NewReader(z)
	members := map[string]bool{".": true}
	buf := make([]byte, 32<<10)
	for {
		h, err := r.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return false
		}
		path := strings.TrimPrefix(h.Name, "./")
		switch h.Typeflag {
		case tar.TypeReg:
			if !sameFile(dir, path, r, h.Size, buf) {
				return false
			}
		case tar.TypeSymlink:
			target, err := dir.Readlink(path)
			if err != nil || target != h.Linkname {
				return false
			}
		default:
			return false
		}
		for p := path; !members[p]; p = filepath.Dir(p) {
			members[p] = true
		}
	}
	return fs.WalkDir(dir.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && (path == ".git" || path == ".github" || path == ".hum") {
			return fs.SkipDir
		}
		// Sample expectations are read anew by the host, never compiled.
		if d.Type().IsRegular() && (path == "app/preview.json" && name == "native-triage" || filepath.Dir(path) == "." && (strings.HasSuffix(path, ".json") || strings.HasSuffix(path, ".md"))) {
			return nil
		}
		if !members[path] || d.Type()&fs.ModeSymlink != 0 && path != "app/src/app.css" {
			return fs.ErrInvalid
		}
		return nil
	}) == nil
}

func runStarter(args []string) (bool, error) {
	switch args[0] {
	case "licenses":
		if len(args) != 2 {
			return true, errors.New("usage: hum licenses DIRECTORY")
		}
		f, err := bundle.Open("bundle/notices.tar.gz")
		if err != nil {
			return true, err
		}
		defer f.Close()
		return true, createProject(args[1], false, f, os.Stdout)
	case "starter-worker":
		if len(args) == 2 {
			switch args[1] {
			case "sqlite":
				return true, sqlite.Preview(os.Stdin, os.Stdout)
			case "native", "native-triage":
				return true, emulate(args[1])
			}
		}
		return true, errors.New("invalid starter worker")
	case "dev", "preview":
	default:
		return false, nil
	}

	offline := slices.Contains(args[1:], "--offline")
	miss := func() (bool, error) {
		if offline {
			return true, errors.New("offline preview requires the unchanged, unconfigured counter or Triage starter from this Hum version; no build was attempted")
		}
		return false, nil
	}
	if !unconfigured() {
		return miss()
	}
	name := "native"
	if _, err := os.Lstat("host/preview.sh"); err == nil {
		name = "native-triage"
	}
	port, checkOnly := 4317, false
	options := args[1:]
	if offline {
		options = slices.DeleteFunc(slices.Clone(options), func(s string) bool { return s == "--offline" })
		if len(options) != len(args)-2 {
			return true, errors.New("supply --offline only once")
		}
	}
	if args[0] == "preview" {
		checkOnly = slices.Equal(options, []string{"--check"})
		if name != "native-triage" || len(options) != 0 && !checkOnly {
			return miss()
		}
	} else if len(options) > 0 {
		if name != "native" || options[0] != "app" || len(options) > 2 {
			return miss()
		}
		if len(options) == 2 {
			p, err := strconv.ParseUint(options[1], 10, 16)
			if err != nil || p == 0 || options[1][0] == '0' {
				return miss()
			}
			port = int(p)
		}
	}
	if !matchesStarter(name) {
		return miss()
	}
	// Once selected, errors are terminal. Never retry with another runtime.
	executable, err := os.Executable()
	if err != nil {
		return true, err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	fmt.Fprintln(os.Stderr, "Offline preview: verified starter, isolated Rattle worker, disposable data. No compiler or Docker.")
	if name == "native-triage" {
		return true, preview.Bundled(ctx, checkOnly, executable)
	}
	return true, preview.Counter(ctx, port, executable)
}
