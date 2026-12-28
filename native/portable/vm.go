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
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"syscall"

	"hum/preview"
	"hum/toolchain"

	"github.com/klauspost/compress/zstd"
)

// Keep the decoder in the distributed CLI. Source-only installations of the
// Linux sandbox and host commands remain standard-library-only and offline.
func unpackKernel(src io.Reader, file string, size int64, out io.Writer) error {
	z, err := zstd.NewReader(src, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return err
	}
	defer z.Close()
	r := tar.NewReader(z)
	for {
		h, err := r.Next()
		if err != nil {
			return err
		}
		if h.Name != file {
			continue
		}
		if h.Typeflag != tar.TypeReg || h.Size != size {
			return errors.New("invalid kernel entry")
		}
		_, err = io.CopyN(out, r, size)
		return err
	}
}

func compilerSetup(args []string, mode string) error {
	install := len(args) >= 3 && slices.Equal(args[:3], []string{"toolchain", "install", mode})
	from := ""
	if install && len(args) == 5 && args[3] == "--from" && filepath.IsAbs(args[4]) {
		from = args[4]
	} else if !(install && len(args) == 3 || slices.Equal(args, []string{"doctor", mode}) || slices.Equal(args, []string{"toolchain", "status", mode})) {
		return fmt.Errorf("use hum toolchain install %[1]s [--from /absolute/folder] or hum toolchain status %[1]s", mode)
	}
	if mode == "--mac" || mode == "--mac-native" {
		return toolchain.PrepareMac(mode, install, from)
	}
	return toolchain.PrepareVM(install, from, unpackKernel)
}

var checkedSource = regexp.MustCompile(`^app/src/([A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.(rt|css|sql|txt|md)$`)

// The compiler sees app/src only. Preview samples are still pinned until
// handoff, but editing a test expectation must not invalidate machine code.
type snapshotID struct {
	source, all [sha256.Size]byte
}

// Read audited files once into a private snapshot. Neither the project launcher
// nor its audit rules run on the host. The application cannot see preview.json,
// a source checkout, a previous build, other project files or host credentials.
func checkedSnapshot(name, stage string) (snapshotID, error) {
	var fingerprint snapshotID
	if !matchesStarter(name, true) {
		return fingerprint, errors.New("VM and Mac builds require the matching native counter or Triage project with unchanged libraries and build rules; no Docker fallback")
	}
	root, err := os.OpenRoot(".")
	if err != nil {
		return fingerprint, err
	}
	defer root.Close()
	h := sha256.New()
	count, left := 0, int64(8<<20)
	copyInput := func(src, dst string) (err error) {
		f, err := regular(root, src)
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		count++
		if info.Sys().(*syscall.Stat_t).Nlink != 1 || count > 511 || info.Size() > left {
			return errors.New("VM and Mac inputs must be private regular files (at most 511 files and 8 MiB total)")
		}
		left -= info.Size()
		fmt.Fprintf(h, "%s\x00%d\x00", dst, info.Size())
		var w io.Writer = h
		if stage != "" {
			path := filepath.Join(stage, dst)
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				return err
			}
			out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				return err
			}
			defer func() { err = errors.Join(err, out.Close()) }()
			w = io.MultiWriter(h, out)
		}
		n, err := io.Copy(w, io.LimitReader(f, info.Size()+1))
		if err != nil || n != info.Size() {
			return errors.New("source changed while taking the build snapshot")
		}
		return nil
	}
	err = fs.WalkDir(root.FS(), "app/src", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if path == "app/src/app.css" && name == "native-triage" {
			return copyInput("app/app.css", path)
		}
		if !checkedSource.MatchString(path) || !d.Type().IsRegular() {
			return errors.New("VM and Mac builds accept only unlinked Rattle modules and text assets under app/src")
		}
		return copyInput(path, path)
	})
	if err != nil {
		return fingerprint, err
	}
	if info, err := root.Lstat("app/src/main.rt"); err != nil || !info.Mode().IsRegular() {
		return fingerprint, errors.New("missing app/src/main.rt")
	}
	h.Sum(fingerprint.source[:0])
	if name == "native-triage" {
		if _, err := root.Lstat("app/preview.json"); err == nil {
			if err := copyInput("app/preview.json", "app/preview.json"); err != nil {
				return fingerprint, err
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fingerprint, err
		}
		if stage != "" {
			if err := os.Link(filepath.Join(stage, "app/src/app.css"), filepath.Join(stage, "app/app.css")); err != nil {
				return fingerprint, err
			}
		}
	}
	h.Sum(fingerprint.all[:0])
	return fingerprint, nil
}

func vmSources(stage string, optimized bool) (err error) {
	f, err := os.OpenFile(filepath.Join(stage, "sources.tar"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	tw := tar.NewWriter(f)
	if optimized {
		if err := tw.WriteHeader(&tar.Header{Name: "hum.o3", Mode: 0444, Typeflag: tar.TypeReg}); err != nil {
			return err
		}
	}
	tree := os.DirFS(stage)
	err = fs.WalkDir(tree, "app/src", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		s, err := d.Info()
		if err != nil {
			return err
		}
		if err := tw.WriteHeader(&tar.Header{Name: path, Size: s.Size(), Mode: 0444, Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		in, err := tree.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		_, err = io.Copy(tw, in)
		return err
	})
	return errors.Join(err, tw.Close())
}

// Both targets include the same Rattle standard library.
func publishRuntimeNotices() error {
	const name = "rattle-licenses.tar.gz"
	f, err := bundle.Open("bundle/notices.tar.gz")
	if err != nil {
		return err
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer z.Close()
	r := tar.NewReader(z)
	for {
		h, err := r.Next()
		if err != nil {
			return fmt.Errorf("reading Rattle notices: %w", err)
		}
		if h.Name == name {
			return publishOutput(r, h.Size, name, 0644, "", nil)
		}
	}
}

func compileSnapshot(ctx context.Context, mode, stage string, inputs toolchain.BuildInputs) (*os.File, int64, error) {
	if mode == "--mac" || mode == "--mac-native" {
		return toolchain.CompileMac(ctx, mode, stage, inputs)
	}
	if err := vmSources(stage, inputs.Optimize); err != nil {
		return nil, 0, err
	}
	initrd, err := bundle.ReadFile("bundle/initrd.gz")
	if err != nil {
		return nil, 0, err
	}
	return toolchain.CompileVM(ctx, stage, initrd, inputs)
}

func runChecked(ctx context.Context, mode, name, action string, checkOnly, fresh bool, port int, app preview.Starter) error {
	stage, err := os.MkdirTemp("", "hum-checked-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	stage, err = filepath.EvalSymlinks(stage)
	if err != nil {
		return err
	}
	start, err := checkedSnapshot(name, stage)
	if err != nil {
		return err
	}
	if err := os.Mkdir(filepath.Join(stage, "host"), 0700); err != nil {
		return err
	}
	if name == "native-triage" {
		if err := os.WriteFile(filepath.Join(stage, "host/preview.sh"), nil, 0600); err != nil {
			return err
		}
	}
	for _, ext := range []string{"sh", "awk"} {
		script := "audit." + ext
		content, err := bundle.ReadFile("bundle/" + script)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(stage, "host", script), content, 0600); err != nil {
			return err
		}
	}
	audit := exec.CommandContext(ctx, "/bin/bash", "host/audit.sh", "app")
	audit.Dir, audit.Env = stage, []string{"PATH=/usr/bin:/bin"}
	audit.Stderr, audit.Stdout = os.Stderr, os.Stderr
	if err := audit.Run(); err != nil {
		return fmt.Errorf("%s build stopped at source audit: %w", mode, err)
	}
	program, size, err := compileSnapshot(ctx, mode, stage, toolchain.BuildInputs{
		Source: start.source, Version: version, Optimize: name == "native", Fresh: fresh,
	})
	if err != nil {
		return err
	}
	defer program.Close()
	current := func() error {
		end, err := checkedSnapshot(name, "")
		if err != nil || end != start || ctx.Err() != nil {
			return errors.New("build interrupted or sources changed; run again to verify the current files")
		}
		return nil
	}
	if action == "build" {
		output := "app/app"
		if mode == "--mac-native" {
			// Never leave a Mac executable where a Linux service expects ELF.
			output = "app/app-macos-arm64"
		}
		if err := publishOutput(program, size, output, 0755, "", func() error {
			if err := current(); err != nil {
				return err
			}
			return publishRuntimeNotices()
		}); err != nil {
			return err
		}
		if mode == "--mac-native" {
			fmt.Fprintln(os.Stderr, "Built .hum/bin/"+output+". Running it directly is not sandboxed; use hum dev --mac-native for preview.")
		}
		return nil
	}
	if err := current(); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Checked edited app. Isolated preview with disposable data.")
	app.Revision = start.all
	if mode == "--mac-native" {
		app.NativeApp = program.Name()
	} else {
		app.Program = program
	}
	return startPreview(ctx, name, filepath.Join(stage, "app"), app, checkOnly, port)
}
