package main

import (
	"context"
	"errors"
	"fmt"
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
	jail      = "/compiler-guest"
	work      = jail + "/work"
	rosetta   = "/rosetta/rosetta"
	allocator = "GLIBC_TUNABLES=glibc.malloc.top_pad=67108864:glibc.malloc.hugetlb=1:glibc.malloc.tcache_count=1000"
)

func setupJail() error {
	for _, dir := range []string{work, jail + "/dev", jail + "/proc", jail + "/sys"} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return err
		}
	}
	// Only harmless character devices exist inside the chroot. The three
	// block devices, the init executable, and PID 1's fds are not exposed.
	for _, dev := range []struct {
		name  string
		minor int
	}{{"null", 3}, {"zero", 5}, {"random", 8}, {"urandom", 9}} {
		p := jail + "/dev/" + dev.name
		if err := syscall.Mknod(p, syscall.S_IFCHR|0666, 1<<8|dev.minor); err != nil {
			return err
		}
		if err := os.Chmod(p, 0666); err != nil {
			return err
		}
	}
	const flags = syscall.MS_RDONLY | syscall.MS_NODEV | syscall.MS_NOSUID | syscall.MS_NOEXEC
	if err := syscall.Mount("proc", jail+"/proc", "proc", flags, "hidepid=2"); err != nil {
		return err
	}
	if err := syscall.Mount("sysfs", jail+"/sys", "sysfs", flags, ""); err != nil {
		return err
	}
	if runtime.GOARCH == "arm64" {
		if err := os.Mkdir(jail+"/rosetta", 0755); err != nil {
			return err
		}
		return syscall.Mount("rosetta", jail+"/rosetta", "virtiofs", syscall.MS_RDONLY|syscall.MS_NODEV|syscall.MS_NOSUID, "")
	}
	return nil
}

// PID 1 owns this dedicated VM; there are no other userspace services. Kill
// and reap any descendant left after a stage before handling its outputs.
func reapChildren() error {
	if err := syscall.Kill(-1, syscall.SIGKILL); err != nil && err != syscall.ESRCH {
		return err
	}
	for {
		_, err := syscall.Wait4(-1, nil, 0, nil)
		switch err {
		case syscall.ECHILD:
			return nil
		case nil, syscall.EINTR:
		default:
			return err
		}
	}
}

func runStage(i int, args []string, id int) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Hour)
	defer cancel()
	// exec.Command does not LookPath either executable: each contains a slash.
	// The child's Dir is resolved inside Chroot, not in the parent's root.
	var cmd *exec.Cmd
	if runtime.GOARCH == "arm64" {
		cmd = exec.CommandContext(ctx, rosetta, args...)
	} else {
		cmd = exec.CommandContext(ctx, args[0], args[1:]...)
	}
	cmd.Dir = "/work"
	cmd.Env = []string{allocator, "HOME=/tmp", "TMPDIR=/tmp", "LC_ALL=C"}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Chroot:     jail,
		Credential: &syscall.Credential{Uid: uint32(id), Gid: uint32(id), Groups: []uint32{}},
	}
	var log proof.Diagnostic
	cmd.Stdout, cmd.Stderr = &log, &log
	cmd.WaitDelay = 2 * time.Second
	err := cmd.Run()
	if reapErr := reapChildren(); reapErr != nil {
		return failure("reaping compiler", reapErr)
	}
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return safeMessage(proof.Stages[i].Label + ": compiler timed out")
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return failure("starting "+proof.Stages[i].Label, err)
	}
	status := fmt.Sprintf("exit %d", exit.ExitCode())
	if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		status = fmt.Sprintf("signal %d", ws.Signal())
	}
	return safeMessage(proof.Stages[i].Label + " (" + status + ")" + log.Summary())
}

func privateDir(p string, id int) error {
	if err := os.Mkdir(p, 0700); err != nil {
		return err
	}
	return os.Chown(p, id, id)
}

func compile(files *proofFiles, disk *os.File) error {
	data, err := os.ReadFile(work + "/plan.json")
	if err != nil {
		return failure("reading proof plan", err)
	}
	_, err = os.Stat(work + "/hum.o3")
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return failure("reading optimization marker", err)
	}
	commands, err := proof.Parse(data, err == nil)
	if err != nil {
		return safeMessage("invalid proof plan")
	}
	dir := work + "/" + proof.AppOut
	if err := os.MkdirAll(dir, 0755); err != nil {
		return failure("creating output directory", err)
	}
	// Sticky root-owned directory: later stages cannot replace sealed inputs.
	if err := os.Chmod(dir, os.ModeSticky|0777); err != nil {
		return failure("protecting output directory", err)
	}
	sealed := make(map[string]bool)
	for i, args := range commands {
		s := proof.Stages[i]
		if s.Verb == "verdict" {
			if err := files.forVerdict(disk); err != nil {
				return failure("loading verdict proofs", err)
			}
		}
		id := 1000 + i
		if err := privateDir(jail+"/tmp", id); err != nil {
			return failure("creating compiler scratch directory", err)
		}
		// Bazel creates declared tree artifact directories before exec.
		cache := dir + "/" + s.Product + ".cache"
		if i != 0 {
			if err := privateDir(cache, id); err != nil {
				return failure("creating proof cache", err)
			}
		}
		if err := runStage(i, args, id); err != nil {
			return err
		}
		if err := os.RemoveAll(jail + "/tmp"); err != nil {
			return failure("removing compiler scratch", err)
		}
		if i != 0 {
			// The cache is not an input to any subsequent Bazel action.
			if err := os.RemoveAll(cache); err != nil {
				return failure("removing proof cache", err)
			}
		}
		products := []string{s.Product}
		if i == 0 {
			products = append(products, "app.rtg")
		}
		for _, name := range products {
			p := filepath.Join(dir, name)
			f, err := os.Lstat(p)
			if err != nil || !f.Mode().IsRegular() || f.Sys().(*syscall.Stat_t).Nlink != 1 {
				return safeMessage(s.Label + ": missing or invalid compiler output")
			}
			if err := os.Chown(p, 0, 0); err != nil {
				return failure("sealing compiler output", err)
			}
			if err := os.Chmod(p, 0444); err != nil {
				return failure("sealing compiler output", err)
			}
			sealed[name] = true
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return failure("reading output directory", err)
		}
		for _, entry := range entries {
			if !sealed[entry.Name()] {
				return safeMessage(s.Label + ": unexpected compiler output")
			}
		}
	}
	return nil
}
