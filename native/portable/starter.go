package main

import (
	"archive/tar"
	"bytes"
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
	"hum/toolchain"
)

func init() {
	starterCommand = runStarter
	checkPreview = checkWithKit
}

// Don't replace a configured service, explicit builder or managed installation
// (including a broken one) with an anonymous, disposable session.
func unconfigured() bool {
	for _, item := range os.Environ() {
		if strings.HasPrefix(item, "HUM_") && !strings.HasPrefix(item, "HUM_CLI=") &&
			!strings.HasPrefix(item, "HUM_APPROVED_ACCESS=") && item != "HUM_BUILD_MODE=auto" {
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
func matchesStarter(name string, editable bool) bool {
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
	library := sha256.New()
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
			// Isolated builds never run project scripts. Only
			// libraries, build rules and the app target constrain its recipe.
			if !editable || strings.HasPrefix(path, "lib/") || path == "app/BUILD.bazel" ||
				path == ".bazelrc" || path == ".bazelversion" || path == "MODULE.bazel" {
				var src io.Reader = r
				if editable && strings.HasPrefix(path, "lib/hum/") {
					sum := sha256.New()
					src = io.TeeReader(r, sum)
					if !sameFile(dir, path, src, h.Size, buf) {
						return false
					}
					fmt.Fprintf(library, "%x  %s\n", sum.Sum(nil), path)
				} else if !sameFile(dir, path, src, h.Size, buf) {
					return false
				}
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
	if editable && fmt.Sprintf("%x", library.Sum(nil)) != toolchain.LibraryDigest {
		return false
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
		if editable && strings.HasPrefix(path, "app/src/") && (d.IsDir() || d.Type().IsRegular()) {
			return nil
		}
		if !members[path] || d.Type()&fs.ModeSymlink != 0 && path != "app/src/app.css" {
			return fs.ErrInvalid
		}
		return nil
	}) == nil
}

// Dispatch only. Never use this test to authorize a build: checkedSnapshot
// still validates all source, library and build inputs for every revision.
func previewProject(name string) bool {
	if _, err := os.Lstat("host/new.mjs"); !errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if _, err := os.Lstat("host/native.sh"); err != nil {
		return false
	}
	if name == "native-triage" {
		return true
	}
	root, err := os.OpenRoot(".")
	if err != nil {
		return false
	}
	defer root.Close()
	target, err := bundle.ReadFile("bundle/counter.bazel")
	return err == nil && sameFile(root, "app/BUILD.bazel", bytes.NewReader(target), int64(len(target)), nil)
}

func starterName() string {
	if _, err := os.Lstat("host/preview.sh"); err == nil {
		return "native-triage"
	}
	return "native"
}

func runStarter(args []string) (bool, error) {
	if len(args) >= 2 && args[0] == "test" && args[1] == "changed" {
		return true, testChanged(args[2:])
	}
	if args[0] == "doctor" && slices.Contains(args[1:], "--json") {
		return diagnosePreview(args[1:])
	}
	mode := ""
	fresh := false
	for _, arg := range args[1:] {
		switch arg {
		case "--vm", "--mac", "--mac-native", "--offline":
			if mode != "" {
				return true, errors.New("choose --offline, --vm, --mac or --mac-native exactly once")
			}
			mode = arg
		case "--fresh":
			if fresh {
				return true, errors.New("use --fresh only once with a VM or Mac build")
			}
			fresh = true
		}
	}
	build := mode != "" && mode != "--offline"
	switch args[0] {
	case "doctor", "toolchain":
		if build {
			return true, compilerSetup(args, mode)
		}
		return false, nil
	case "build":
		if !build && !fresh {
			return false, nil
		}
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
				elf, err := bundle.ReadFile("bundle/" + args[1] + ".elf")
				if err != nil {
					return true, err
				}
				return true, emulate(elf)
			case "verdict":
				f := os.NewFile(3, "checked app")
				if f == nil {
					return true, errGuest
				}
				defer f.Close()
				info, err := f.Stat()
				if err != nil || !info.Mode().IsRegular() || info.Size() > 32<<20 {
					return true, errGuest
				}
				// VM records include a 48-byte envelope. The Mac compiler
				// passes a bare ELF. Both descriptors point at the first byte.
				offset, err := f.Seek(0, io.SeekCurrent)
				if err != nil || offset != 0 && offset != 48 || info.Size() <= offset {
					return true, errGuest
				}
				elf := make([]byte, info.Size()-offset)
				if _, err := io.ReadFull(f, elf); err != nil {
					return true, errGuest
				}
				return true, emulate(elf)
			}
		}
		return true, errors.New("invalid starter worker")
	case "watch":
		if mode == "--offline" {
			return true, errors.New("watch requires a compiler; use hum dev --offline for an unchanged starter")
		}
	case "dev", "preview":
	default:
		if build {
			return true, errors.New("unsupported VM or Mac command; no other builder was started")
		}
		return false, nil
	}

	name := starterName()
	plain := unconfigured()
	automatic := mode == "" && args[0] != "build" && plain && previewProject(name)
	var suggested string
	if automatic {
		suggested, build = toolchain.PreviewMode()
		if build {
			mode = suggested
		}
	}
	if fresh && !build {
		return true, errors.New("--fresh requires a VM or Mac build, not --offline")
	}
	miss := func() (bool, error) {
		if build {
			return true, fmt.Errorf("use hum build %[1]s, hum dev %[1]s, hum watch %[1]s or hum preview %[1]s [--check] inside an unconfigured counter or Triage project, without other build or service settings", mode)
		}
		if mode == "--offline" {
			return true, errors.New("offline preview requires the unchanged, unconfigured counter or Triage starter from this Hum version; no build was attempted")
		}
		if automatic {
			return true, errors.New("use hum dev or hum watch (optional app and port for the counter), or hum preview [--check] in Triage")
		}
		return false, nil
	}
	if !plain {
		return miss()
	}
	port, checkOnly := 4317, false
	options := args[1:]
	if !automatic && mode != "" || fresh {
		options = slices.DeleteFunc(slices.Clone(options), func(s string) bool { return s == mode || s == "--fresh" })
	}
	if args[0] == "preview" {
		checkOnly = slices.Equal(options, []string{"--check"})
		if name != "native-triage" || len(options) != 0 && !checkOnly {
			return miss()
		}
	} else if args[0] == "build" {
		if len(options) != 0 && !slices.Equal(options, []string{"app"}) {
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
	if !build && (args[0] == "watch" || !matchesStarter(name, false)) {
		if !automatic {
			return miss()
		}
		// Never hand an unconfigured starter to its launcher just because
		// a checked preview is unavailable, even if the launcher was edited.
		if !matchesStarter(name, true) {
			return true, errors.New("these files do not match a supported preview project. Check the libraries and build rules with ./hum doctor before choosing a regular build. No other builder was started")
		}
		return true, fmt.Errorf("a compiler is required to preview edits or watch for saves. Run hum toolchain install %s, then retry. No download or other build was started", suggested)
	}
	// Once selected, errors are terminal. Never retry with another runtime.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	if build {
		if automatic {
			fmt.Fprintln(os.Stderr, "Auto-selected preview compiler:", mode)
		}
		run := func(ctx context.Context, app preview.Starter) error {
			return runChecked(ctx, mode, name, args[0], checkOnly, fresh, port, app, os.Stderr)
		}
		if args[0] == "dev" || args[0] == "watch" {
			return true, preview.Watch(ctx, port, name == "native-triage", watchSources(name), run)
		}
		return true, run(ctx, preview.Starter{})
	}
	fmt.Fprintln(os.Stderr, "Offline preview: verified starter, isolated Rattle worker, disposable data. No compiler or Docker.")
	return true, startPreview(ctx, name, "app", preview.Starter{}, checkOnly, port)
}

func startPreview(ctx context.Context, name, pkg string, app preview.Starter, checkOnly bool, port int) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	app.Executable = executable
	if name == "native-triage" {
		return app.Inbox(ctx, pkg, checkOnly)
	}
	return app.Counter(ctx, port)
}
