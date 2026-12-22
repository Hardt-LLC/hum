package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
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
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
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
func main() {
	syscall.Umask(0077)
	code, err := run(os.Args[1:], socketPath, "/state")
	if err != nil {
		fmt.Fprintln(os.Stderr, "hum-sqlite:", err)
	}
	os.Exit(code)
}
