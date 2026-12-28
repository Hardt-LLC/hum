package toolchain

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"debug/elf"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"hum/toolchain/internal/proof"
)

const (
	macSandbox   = "/usr/bin/sandbox-exec"
	macDirectory = "mac-" + macRelease + "-darwin-arm64"
	macFile      = "hum-rattle-3237c1496-darwin-arm64.tar.gz"
)

var macArchive = vmAsset{macFile, "https://github.com/Hardt-LLC/hum/releases/download/" + macRelease + "/" + macFile, macBytes, macDigest}

// macTree binds the precise file set, names, lengths and bytes, not just the
// executable. AnTT's dependency proofs belong to this specific compiler build.
// Hash in WalkDir order, matching kit/mac.py. No project-provided manifest.
func macTree(r *os.Root) (string, error) {
	h := sha256.New()
	buf := make([]byte, 128<<10)
	left := int64(4 << 30)
	err := fs.WalkDir(r.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		st, err := entry.Info()
		if err != nil {
			return err
		}
		if !owned(st) || st.Mode().Perm()&0022 != 0 || !proof.Allowed(name, st.IsDir(), false) {
			return errIntegrity
		}
		if st.IsDir() {
			return nil
		}
		if !st.Mode().IsRegular() || st.Sys().(*syscall.Stat_t).Nlink != 1 || st.Size() > left ||
			(st.Mode().Perm()&0111 != 0) != (name == proof.Compiler) || st.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
			return errIntegrity
		}
		left -= st.Size()
		f, err := r.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer f.Close()
		if got, err := f.Stat(); err != nil || !os.SameFile(got, st) {
			return errIntegrity
		}
		fmt.Fprintf(h, "%s\x00%d\x00", name, st.Size())
		n, err := io.CopyBuffer(h, io.LimitReader(f, st.Size()+1), buf)
		if err != nil || n != st.Size() {
			return errIntegrity
		}
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), err
}

func unpackMac(r *os.Root, input io.Reader) error {
	t := tar.NewReader(input)
	left := int64(4 << 30)
	buf := make([]byte, 128<<10)
	for range 20000 {
		h, err := t.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil || h.Typeflag != tar.TypeReg || h.Linkname != "" || h.Size < 0 || h.Size > left ||
			h.Name == "plan.json" && h.Size > proof.MaxPlan || !proof.Allowed(h.Name, false, false) {
			return errIntegrity
		}
		left -= h.Size
		if err := r.MkdirAll(filepath.Dir(h.Name), 0700); err != nil {
			return err
		}
		mode := fs.FileMode(0600)
		if h.Name == proof.Compiler {
			mode = 0700
		}
		f, err := r.OpenFile(h.Name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return err
		}
		n, err := io.CopyBuffer(struct{ io.Writer }{f}, t, buf)
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
		if n != h.Size {
			return errIntegrity
		}
	}
	return errIntegrity
}

func installMac(r *os.Root, from string) error {
	if err := macArchive.fetch(r, from); err != nil {
		return err
	}
	f, err := r.Open(macFile)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := r.Remove(macFile); err != nil {
		return err
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer z.Close()
	return unpackMac(r, z)
}

func macPath(install bool, from string) (string, error) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" || os.Geteuid() == 0 {
		return "", errors.New("--mac requires Apple Silicon and a non-root account")
	}
	if st, err := os.Stat(macSandbox); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return "", errors.New("--mac requires the macOS sandbox; no other builder was started")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if err := stableVMDir(home); err != nil {
		return "", err
	}
	p, err := parent(install)
	if err != nil {
		return "", err
	}
	defer p.Close()
	name := macDirectory
	if _, err := p.Lstat(name); install && errors.Is(err, fs.ErrNotExist) {
		stage, err := os.MkdirTemp(p.Name(), ".install-mac-")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(stage)
		name = filepath.Base(stage)
	}
	r, err := openDir(p, name, true)
	if err != nil {
		return "", err
	}
	defer r.Close()
	if name != macDirectory {
		if err := installMac(r, from); err != nil {
			return "", err
		}
	}
	sum, err := macTree(r)
	if err != nil {
		return "", err
	}
	if sum != macTreeDigest {
		return "", fmt.Errorf("%w: Mac compiler or proof inputs changed", errIntegrity)
	}
	if name != macDirectory {
		if err := p.Rename(name, macDirectory); err != nil {
			return "", err
		}
	}
	return filepath.Join(p.Name(), macDirectory), nil
}

// PrepareMac only installs files. No compiler or user code runs at install time.
func PrepareMac(install bool, from string) error {
	dir, err := macPath(install, from)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !install {
			return errors.New("no Mac compiler installed; run hum toolchain install --mac")
		}
		return fmt.Errorf("cannot verify Mac compiler: %w", err)
	}
	fmt.Println("Verified experimental Apple Silicon cross-compiler:", dir)
	fmt.Println("Use hum dev --mac to preview locally. hum build --mac produces a Linux x86-64 executable.")
	return nil
}

// Each invocation can read the audited snapshot, verified dependencies and
// earlier products, but can write only its own declared outputs. No network,
// home, subprocess creation, application launch, or other project files.
// Parameters are passed as data, never interpolated into the sandbox policy.
const macPolicy = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease" "kern.osversion" "kern.ostype" "kern.argmax"))
(allow process-exec (literal (param "BIN")))
(allow file-read* file-map-executable (literal (param "BIN")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read-metadata (path-ancestors (param "KIT")) (path-ancestors (param "SOURCE")) (path-ancestors (param "OUT")))
(allow file-read* (literal (param "WORK")) (subpath (param "KIT")) (subpath (param "SOURCE")) (subpath (param "BUILD"))
    (literal (param "EXTERNAL")) (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
(allow file-write* (subpath (param "CACHE")) (literal (param "OUT")) (literal (param "EXTRA")))`

func macCommand(ctx context.Context, bin, kit, work, product string, args []string) *exec.Cmd {
	out := filepath.Join(work, proof.AppOut, product)
	extra := out
	switch product {
	case "app.rtb":
		extra = filepath.Join(work, proof.AppOut, "app.rtg")
	case "app.verdict":
		// Rattle writes then renames this sibling, never the whole directory.
		extra = out + ".0.partial"
	}
	flags := []string{"-D", "BIN=" + bin, "-D", "KIT=" + kit, "-D", "WORK=" + work, "-D", "SOURCE=" + filepath.Join(work, "app/src"),
		"-D", "BUILD=" + filepath.Join(work, "bazel-out"), "-D", "EXTERNAL=" + filepath.Join(work, "external"),
		"-D", "OUT=" + out, "-D", "CACHE=" + out + ".cache", "-D", "EXTRA=" + extra, "-p", macPolicy, bin}
	cmd := exec.CommandContext(ctx, macSandbox, append(flags, args...)...)
	cmd.Dir, cmd.Env = work, []string{"HOME=/var/empty", "TMPDIR=/var/empty", "LC_ALL=C"}
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

func macStage(ctx context.Context, dir, work string, i int, args []string) error {
	stage := proof.Stages[i]
	out := filepath.Join(work, proof.AppOut, stage.Product)
	cache := out + ".cache"
	if err := os.Mkdir(cache, 0700); err != nil {
		return err
	}
	cmd := macCommand(ctx, filepath.Join(dir, proof.Compiler), dir, work, stage.Product, args[1:])
	var log proof.Diagnostic
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("Rattle compiler: %s (%v)%s", stage.Label, err, log.Summary())
	}
	if err := os.RemoveAll(cache); err != nil {
		return err
	}
	products := []string{out}
	if i == 0 {
		products = append(products, filepath.Join(work, proof.AppOut, "app.rtg"))
	}
	for _, name := range products {
		st, err := os.Lstat(name)
		if err != nil || !st.Mode().IsRegular() || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
			return fmt.Errorf("%s: missing or invalid compiler output", stage.Label)
		}
		if err := os.Chmod(name, 0400); err != nil {
			return err
		}
	}
	return nil
}

// CompileMac runs the native compiler, not the resulting Linux executable.
// Keep inputs on disk between builds, never a project cache or previous result.
func CompileMac(parent context.Context, work string, optimize bool) (*os.File, int64, error) {
	if err := stableVMDir(work); err != nil {
		return nil, 0, err
	}
	dir, err := macPath(false, "")
	if err != nil {
		return nil, 0, fmt.Errorf("cannot use Mac compiler; check hum doctor --mac: %w", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "plan.json"))
	if err != nil {
		return nil, 0, err
	}
	commands, err := proof.Parse(data, optimize)
	if err != nil {
		return nil, 0, err
	}
	if err := os.MkdirAll(filepath.Join(work, proof.AppOut), 0700); err != nil {
		return nil, 0, err
	}
	for _, path := range []string{"external", proof.Bin + "/external", proof.Bin + "/lib"} {
		if err := os.Symlink(filepath.Join(dir, path), filepath.Join(work, path)); err != nil {
			return nil, 0, err
		}
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	fmt.Fprintln(os.Stderr, "Checking Rattle with the experimental Apple Silicon cross-compiler. macOS sandbox, no network or VM.")
	for i, args := range commands {
		if err := macStage(ctx, dir, work, i, args); err != nil {
			return nil, 0, err
		}
	}
	path := filepath.Join(work, proof.AppOut, "app.verdict")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	if err := os.Remove(path); err != nil {
		f.Close()
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > resultSize {
		f.Close()
		return nil, 0, errors.New("invalid Mac compiler verdict")
	}
	e, err := elf.NewFile(f)
	if err != nil || e.Class != elf.ELFCLASS64 || e.Data != elf.ELFDATA2LSB || e.Machine != elf.EM_X86_64 || e.Type != elf.ET_EXEC && e.Type != elf.ET_DYN {
		f.Close()
		return nil, 0, errors.New("verdict is not a Linux x86-64 executable")
	}
	return f, st.Size(), nil
}
