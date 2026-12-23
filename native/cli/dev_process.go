package main

import (
	"context"
	"errors"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type devProcess struct {
	pid     int
	mu      sync.Mutex
	reaping bool // under mu: once set, never signal this numeric PID again
	done    chan struct{}
	err     error // published by closing done
}

func startDevProcess(cmd *exec.Cmd) (*devProcess, error) {
	cmd.SysProcAttr = devProcessAttrs()
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &devProcess{pid: cmd.Process.Pid, done: make(chan struct{})}
	go func() {
		// Observe exit without reaping. The zombie reserves its PID/PGID
		// until we have killed any helpers that outlived the group leader.
		observed := devWaitForExit(p.pid)
		p.mu.Lock()
		p.reaping = true
		if !errors.Is(observed, syscall.ECHILD) {
			_ = syscall.Kill(-p.pid, syscall.SIGKILL)
		}
		p.mu.Unlock()
		p.err = errors.Join(observed, cmd.Wait())
		close(p.done)
	}()
	return p, nil
}

func (p *devProcess) signal(sig syscall.Signal) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.reaping {
		_ = syscall.Kill(-p.pid, sig)
	}
}

// The SQLite supervisor forwards TERM to its separate application group; on
// Linux its own parent-death hook protects the app even on forced shutdown.
func (p *devProcess) stop() {
	select {
	case <-p.done:
		return
	default:
	}
	p.signal(syscall.SIGTERM)
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-p.done:
	case <-timer.C:
		p.signal(syscall.SIGKILL)
		<-p.done
	}
}

func runDevBuild(ctx context.Context, cmd *exec.Cmd, log *devBuildLog) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	cmd.Stdout, cmd.Stderr = log, log
	p, err := startDevProcess(cmd)
	if err != nil {
		return err
	}
	select {
	case <-p.done:
		return p.err
	case <-ctx.Done():
		p.stop()
		return ctx.Err()
	}
}
