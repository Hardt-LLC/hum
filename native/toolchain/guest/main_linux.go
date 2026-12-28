// PID 1 for the offline compiler VM. The only host exchange is through
// immutable kit/source block devices and a fresh single-record result disk.
package main

import (
	"crypto/sha256"
	"debug/elf"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"syscall"
	"time"

	"hum/toolchain/internal/proof"
)

const (
	resultDisk = "/dev/vdc"
	diskSize   = 32 << 20
	headerSize = 48
)

type safeMessage string

func (s safeMessage) Error() string { return string(s) }

// Underlying errors may embed an untrusted archive path, compiler output or
// JSON token. Only report fixed operation names and system error numbers.
func failure(op string, err error) safeMessage {
	var errno syscall.Errno
	switch {
	case errors.As(err, &errno):
		return safeMessage(fmt.Sprintf("%s: %s (errno %d)", op, errno.Error(), errno))
	case errors.Is(err, invalidTar), errors.Is(err, io.ErrUnexpectedEOF):
		return safeMessage(op + ": invalid or incomplete tar archive")
	default:
		return safeMessage(op + " failed")
	}
}

func disksReady() error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		ready := true
		for _, path := range []string{"/dev/vda", "/dev/vdb", resultDisk} {
			f, err := os.Lstat(path)
			if errors.Is(err, os.ErrNotExist) {
				ready = false
				continue
			}
			if err != nil || f.Mode()&(os.ModeDevice|os.ModeCharDevice) != os.ModeDevice {
				return safeMessage("invalid compiler block device")
			}
		}
		if ready {
			return nil
		}
		if !time.Now().Before(deadline) {
			return safeMessage("timed out waiting for compiler disks")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func loadSources() error {
	f, err := os.Open("/dev/vdb")
	if err != nil {
		return err
	}
	defer f.Close()
	return unpack(work, f, nil)
}

func record(magic string, r io.Reader, n int64) error {
	if n < 1 || n > diskSize-headerSize || (magic == "HUMERR01" && n > 16<<10) {
		return safeMessage("invalid result size")
	}
	f, err := os.OpenFile(resultDisk, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if size, err := f.Seek(0, io.SeekEnd); err != nil || size != diskSize {
		return safeMessage("invalid result disk size")
	}
	// Publish the header only after the entire payload has reached the disk.
	// A guest or host crash during compilation must not look like success.
	var header [headerSize]byte
	h := sha256.New()
	if _, err := io.CopyN(io.MultiWriter(io.NewOffsetWriter(f, headerSize), h), r, n); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	copy(header[:8], magic)
	binary.BigEndian.PutUint64(header[8:16], uint64(n))
	h.Sum(header[16:16])
	if _, err := f.WriteAt(header[:], 0); err != nil {
		return err
	}
	return f.Sync()
}

func deliver() error {
	f, err := os.Open(work + "/" + proof.AppOut + "/app.verdict")
	if err != nil {
		return failure("opening verdict", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > diskSize-headerSize {
		return safeMessage("invalid verdict file or size")
	}
	e, err := elf.NewFile(f)
	if err != nil || e.Class != elf.ELFCLASS64 || e.Data != elf.ELFDATA2LSB || e.Machine != elf.EM_X86_64 || (e.Type != elf.ET_EXEC && e.Type != elf.ET_DYN) {
		return safeMessage("verdict is not a Linux x86-64 executable")
	}
	if err := record("HUMVM001", f, info.Size()); err != nil {
		return failure("writing verdict disk", err)
	}
	return nil
}

func boot() error {
	syscall.Umask(0022)
	if err := os.MkdirAll("/dev", 0755); err != nil {
		return failure("creating device directory", err)
	}
	if err := syscall.Mount("devtmpfs", "/dev", "devtmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755"); err != nil {
		return failure("mounting device filesystem", err)
	}
	if err := disksReady(); err != nil {
		return err
	}
	if runtime.GOARCH != "arm64" && runtime.GOARCH != "amd64" {
		return safeMessage("unsupported guest architecture")
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{}); err != nil {
		return failure("disabling core dumps", err)
	}
	if err := setupJail(); err != nil {
		return failure("preparing compiler filesystem", err)
	}
	disk, err := os.Open("/dev/vda")
	if err != nil {
		return failure("opening compiler disk", err)
	}
	defer disk.Close()
	var files proofFiles
	if err := unpack(work, disk, &files); err != nil {
		return failure("loading compiler kit", err)
	}
	if err := loadSources(); err != nil {
		return failure("loading application sources", err)
	}
	if err := compile(&files, disk); err != nil {
		return err
	}
	return deliver()
}

func main() {
	if os.Getpid() != 1 {
		return
	}
	defer func() {
		syscall.Sync()
		_ = syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
		// PID 1 must never return and trigger a kernel panic. Retry a failed
		// poweroff rather than starting any rescue or interactive program.
		for {
			time.Sleep(time.Second)
			_ = syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
		}
	}()
	var err error
	defer func() {
		if recover() != nil {
			err = safeMessage("internal compiler guest failure")
		}
		if err != nil {
			msg, ok := err.(safeMessage)
			if !ok {
				msg = "internal compiler guest error"
			}
			s := string(msg) + "\n"
			if writeErr := record("HUMERR01", strings.NewReader(s), int64(len(s))); writeErr != nil {
				fmt.Fprintln(os.Stderr, "could not report compiler result:", msg)
			}
		}
	}()
	err = boot()
}
