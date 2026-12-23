// Package sqlite supervises one Rattle application and its private SQLite handle.
package sqlite

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
)

const socketPath = "/tmp/hum-sqlite.sock"

func run(args []string, socket, dir string) (int, error) {
	if len(args) == 0 {
		return 2, errors.New("usage: /hum-sqlite APP [APP_ARGS...]")
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		return 1, err
	}
	defer ln.Close()
	if err = os.Chmod(socket, 0600); err != nil {
		return 1, err
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Linux delivers the parent-death signal on termination of the thread
	// which created the child, not just on termination of this process.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	cmd.SysProcAttr = childProcess()
	sig := make(chan os.Signal, 4)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT)
	defer signal.Stop(sig)
	if err = cmd.Start(); err != nil {
		return 1, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := ln.AcceptUnix()
		ln.Close() // exactly one client; never replace a disconnected application
		if err != nil {
			return
		}
		serve(ctx, conn, dir, operationTimeout)
	}()
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	for {
		select {
		case s := <-sig:
			syscall.Kill(-cmd.Process.Pid, s.(syscall.Signal))
		case err := <-exited:
			cancel()
			ln.Close()
			<-done
			if err == nil {
				return 0, nil
			}
			if status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				return 128 + int(status.Signal()), nil
			}
			if code := cmd.ProcessState.ExitCode(); code >= 0 {
				return code, nil
			}
			return 1, err
		}
	}
}

// Hold a shared lock before launching the app, even if it has not opened
// app.sqlite yet. Recovery takes the exclusive lock on the same directory.
func runLocked(args []string, socket, dir string) (int, error) {
	f, err := lockDirectory(dir, syscall.LOCK_SH)
	if err != nil {
		return 1, err
	}
	defer f.Close()
	return run(args, socket, dir)
}

func Container(args []string) (int, error) {
	return runLocked(args, socketPath, "/state")
}

// Local is linked into the Linux CLI. A random 0700 socket directory keeps
// independent projects separate without a global /tmp name or Docker mount.
func Local(dir string, args []string) (int, error) {
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil || resolved != dir || !filepath.IsAbs(dir) || len(args) == 0 || !filepath.IsAbs(args[0]) {
		return 2, errors.New("expected absolute, physical SQLite and application paths")
	}
	info, err := os.Lstat(dir)
	if err != nil || info.Mode() != os.ModeDir|0700 || !owned(info) {
		return 2, errors.New("expected a private caller-owned SQLite directory")
	}
	tmp, err := os.MkdirTemp("/tmp", "hum-db-")
	if err != nil {
		return 1, err
	}
	defer os.Remove(tmp)
	socket := filepath.Join(tmp, "s")
	return runLocked(append(args, "--sqlite-socket", socket), socket, dir)
}
