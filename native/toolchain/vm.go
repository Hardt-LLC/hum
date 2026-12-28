package toolchain

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
	"unicode"
	"unicode/utf8"
)

const resultSize = 32 << 20

// CompilerError distinguishes a compiler response from a host or runner error.
// A guest response must still be validated before use in a structured report.
type CompilerError string

func (e CompilerError) Error() string { return "Rattle compiler: " + string(e) }

// The compiler never writes a host path. The only writable device is a fresh,
// fixed-length result disk. A poweroff or a zero exit status is not a verdict.
func readVerdict(f *os.File) (int64, error) {
	var head [48]byte
	bad := errors.New("no complete checked VM verdict; no previous build was used")
	if _, err := f.ReadAt(head[:], 0); err != nil {
		return 0, bad
	}
	kind := string(head[:8])
	n := int64(binary.BigEndian.Uint64(head[8:16]))
	const offset = int64(len(head))
	if n <= 0 || n > resultSize-offset || kind != "HUMVM001" && (kind != "HUMERR01" || n > 16384) {
		return 0, bad
	}
	h := sha256.New()
	if _, err := io.CopyN(h, io.NewSectionReader(f, offset, n), n); err != nil || !bytes.Equal(head[16:], h.Sum(nil)) {
		return 0, bad
	}
	if kind == "HUMERR01" {
		msg := make([]byte, n)
		if _, err := f.ReadAt(msg, offset); err != nil || !utf8.Valid(msg) || bytes.IndexFunc(msg, func(r rune) bool {
			return r != '\n' && r != '\t' && !unicode.IsPrint(r)
		}) >= 0 {
			return 0, bad
		}
		return 0, CompilerError(bytes.TrimSpace(msg))
	}
	var ident [20]byte
	if _, err := f.ReadAt(ident[:], offset); n < 64 || err != nil || string(ident[:7]) != "\x7fELF\x02\x01\x01" || binary.LittleEndian.Uint16(ident[18:]) != 62 {
		return 0, bad
	}
	if err := f.Truncate(offset + n); err != nil {
		return 0, err
	}
	_, err := f.Seek(offset, io.SeekStart)
	return n, err
}

func virtualMachine(ctx context.Context, dir, work string) *exec.Cmd {
	kernel := filepath.Join(dir, "kernel")
	disks := []string{filepath.Join(dir, "compiler.tar"), filepath.Join(work, "sources.tar"), filepath.Join(work, "result")}
	if runtime.GOOS == "darwin" {
		const flags = "console=hvc0 quiet panic=1"
		args := []string{"--log-level", "error", "--cpus", "4", "--memory", "10240", "--kernel", kernel, "--initrd", filepath.Join(work, "initrd"), "--kernel-cmdline", flags,
			"--device", "virtio-rng", "--device", "virtio-serial,logFilePath=" + filepath.Join(work, "boot.log")}
		if runtime.GOARCH == "arm64" {
			// Never request Rosetta installation or ignore a missing translator.
			args = append(args, "--device", "rosetta,mountTag=rosetta")
		}
		for i, path := range disks {
			d := "virtio-blk,path=" + path
			if i < 2 {
				d += ",readonly"
			}
			args = append(args, "--device", d)
		}
		return exec.CommandContext(ctx, filepath.Join(dir, vmRunner), args...)
	}
	// TCG provides an x86-64 guest on ARM Linux without elevated privileges,
	// host binfmt registration, /dev/kvm or an existing container daemon.
	const flags = "console=ttyS0 quiet panic=1"
	args := []string{"-nodefaults", "-no-user-config", "-display", "none", "-serial", "null", "-monitor", "none", "-nic", "none", "-no-reboot",
		"-machine", "q35", "-accel", "tcg,thread=multi", "-cpu", "max", "-smp", "4", "-m", "10240", "-kernel", kernel, "-initrd", filepath.Join(work, "initrd"), "-append", flags, "-device", "virtio-rng-pci"}
	for i, path := range disks {
		d := fmt.Sprintf("id=d%d,if=none,format=raw,file=%s", i, path)
		if i < 2 {
			d += ",readonly=on"
		}
		args = append(args, "-drive", d, "-device", fmt.Sprintf("virtio-blk-pci,drive=d%d", i))
	}
	return exec.CommandContext(ctx, linuxRunner, args...)
}

// CompileVM returns an open, unlinked file positioned at the checked ELF.
// Preview never opens an executable or receipt from the project directory.
func CompileVM(parent context.Context, work string, initrd []byte, inputs BuildInputs) (*os.File, int64, error) {
	if err := stableVMDir(work); err != nil {
		return nil, 0, err
	}
	dir, err := vmPath()
	if err != nil {
		return nil, 0, fmt.Errorf("cannot use VM compiler; check hum toolchain status --vm: %w", err)
	}
	return inputs.compile(parent, "--vm", work, initrd, func(_ *buildCache) (*os.File, int64, error) {
		return runVMCompiler(parent, dir, work, initrd)
	})
}

func runVMCompiler(parent context.Context, dir, work string, initrd []byte) (*os.File, int64, error) {
	if err := os.WriteFile(filepath.Join(work, "initrd"), initrd, 0600); err != nil {
		return nil, 0, err
	}
	f, err := os.OpenFile(filepath.Join(work, "result"), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, 0, err
	}
	keep := false
	defer func() {
		if !keep {
			f.Close()
		}
	}()
	if err := f.Truncate(resultSize); err != nil {
		return nil, 0, err
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Minute)
	defer cancel()
	fmt.Fprintln(os.Stderr, "Checking Rattle in a disposable local VM. No network or shared project directory.")
	vm := virtualMachine(ctx, dir, work)
	vm.Dir, vm.Env = work, []string{"HOME=" + work, "PATH=/usr/bin:/bin"}
	// A virtual console is for boot only. Neither a crash nor app-controlled
	// output may write to the terminal or pollute the check-only JSON report.
	if err := vm.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, 0, ctx.Err()
		}
		return nil, 0, fmt.Errorf("local compiler VM stopped (%v); check virtualization, RAM and on Apple Silicon, Rosetta for Linux", err)
	}
	if err := os.Remove(f.Name()); err != nil {
		return nil, 0, err
	}
	n, err := readVerdict(f)
	if err != nil {
		return nil, 0, err
	}
	keep = true
	return f, n, nil
}
