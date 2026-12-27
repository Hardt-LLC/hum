//go:build cgo

// Package sqlite serves the native Hum transaction protocol over a private Unix socket.
package sqlite

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const socketPath = "/tmp/hum-sqlite.sock"

// Keep reading one request ahead so EOF can interrupt an expensive sqlite3_step
// via its progress handler. A partial frame at EOF is never dispatched. Drain
// an oversized frame without allocating it and return a single null for it.
func frames(conn net.Conn, requests chan<- []byte, done <-chan struct{}, cancel cancelFlag) {
	defer close(requests)
	defer cancel.stop()
	r := bufio.NewReaderSize(conn, maxFrame+1)
	for {
		line, err := readFrame(r)
		if err != nil {
			return
		}
		select {
		case requests <- bytes.Clone(line):
		case <-done:
			return
		}
	}
}
func serve(ctx context.Context, conn net.Conn, dir string, timeout time.Duration) {
	defer conn.Close()
	cancel := makeFlag()
	if cancel.p == nil {
		return
	}
	defer cancel.free()
	// Child exit must interrupt SQLite even if the reader is holding a pipelined
	// frame and cannot observe socket EOF until the previous call completes.
	stopped := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { cancel.stop(); conn.Close(); close(stopped) })
	defer func() {
		if !stop() {
			<-stopped
		}
	}()
	s := session{dir: dir, openDurable: storage, cancel: cancel, timeout: timeout}
	defer func() { s.db.close() }()
	requests := make(chan []byte)
	done := make(chan struct{})
	readerDone := make(chan struct{})
	go func() { defer close(readerDone); frames(conn, requests, done, cancel) }()
	defer func() { close(done); conn.Close(); <-readerDone }()
	for line := range requests {
		if ctx.Err() != nil {
			return
		}
		answer := s.handle(line)
		b := net.Buffers{answer, []byte{'\n'}}
		if _, err := b.WriteTo(conn); err != nil || s.fatal {
			return
		}
	}
}

// Go's default unlink-on-close would also unlink a replacement socket.
// In our protected parent directory only the caller can move the bound name.
// Never remove a pre-existing entry (including a stale socket) to obtain it.
type boundSocket struct {
	*net.UnixListener
	entry os.FileInfo
	once  sync.Once
}

func bindSocket(path string) (*boundSocket, error) {
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	ln.SetUnlinkOnClose(false)
	entry, err := os.Lstat(path)
	if err != nil || entry.Mode().Type() != os.ModeSocket || !owned(entry) {
		ln.Close()
		return nil, errors.New("cannot identify bound SQLite socket")
	}
	s := &boundSocket{UnixListener: ln, entry: entry}
	if err := os.Chmod(path, 0600); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

func (s *boundSocket) close() {
	s.once.Do(func() {
		path := s.Addr().String()
		if current, err := os.Lstat(path); err == nil && os.SameFile(s.entry, current) {
			os.Remove(path)
		}
		s.UnixListener.Close()
	})
}

// Listen serves one session at a time until ctx is canceled. It neither starts
// an application nor opens a database before a client requests one. Hold the
// shared recovery lock between sessions as well as during each transaction.
func Listen(ctx context.Context, dir, socket string) error {
	if err := snapshotDirectory(dir); err != nil {
		return err
	}
	if !filepath.IsAbs(socket) || filepath.Clean(socket) != socket || strings.ContainsAny(socket, "\x00\r\n") {
		return errors.New("expected a clean absolute SQLite socket path")
	}
	parent := filepath.Dir(socket)
	if parent != dir {
		if err := snapshotDirectory(parent); err != nil {
			return err
		}
	} else {
		switch filepath.Base(socket) {
		case "app.sqlite", "app.sqlite-journal", "app.sqlite-wal", "app.sqlite-shm":
			return errors.New("SQLite socket conflicts with database path")
		}
	}
	lock, err := lockDirectory(dir, syscall.LOCK_SH)
	if err != nil {
		return err
	}
	defer lock.Close()
	ln, err := bindSocket(socket)
	if err != nil {
		return err
	}
	defer ln.close()
	stop := context.AfterFunc(ctx, ln.close)
	defer stop()
	for {
		conn, err := ln.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		// serve closes the database (rolling back uncommitted writes) and
		// joins its frame reader before we accept another client.
		serve(ctx, conn, dir, operationTimeout)
	}
}

func run(args []string, socket, dir string) (int, error) {
	if len(args) == 0 {
		return 2, errors.New("usage: /hum-sqlite APP [APP_ARGS...]")
	}
	ln, err := bindSocket(socket)
	if err != nil {
		return 1, err
	}
	defer ln.close()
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
		ln.close() // exactly one client; never replace a disconnected application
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
			ln.close()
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
