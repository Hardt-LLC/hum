// Package relay publishes one anonymous server without sharing the host network.
package relay

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

// Run implements the private sandbox-relay command used by host/sandbox.sh.
func Run(args []string) error {
	if len(args) < 2 {
		return errors.New("expected sandbox-relay listen|forward PORT")
	}
	port, err := strconv.ParseUint(args[1], 10, 16)
	if err != nil || port == 0 || strconv.FormatUint(port, 10) != args[1] {
		return errors.New("invalid sandbox listener port")
	}
	addr := "127.0.0.1:" + args[1]
	switch {
	case args[0] == "listen" && len(args) > 3 && args[2] == "/usr/bin/bwrap":
		// Only the listener crosses into the private network namespace, not an
		// outbound socket or a client-selected destination. FD 4 is the filter.
		ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(port)})
		if err != nil {
			return err
		}
		defer ln.Close()
		f, err := ln.File()
		if err != nil {
			return err
		}
		defer f.Close()
		filter := os.NewFile(4, "sandbox-filter")
		if filter == nil {
			return errors.New("missing sandbox filter")
		}
		defer filter.Close()
		cmd := exec.Command(args[2], args[3:]...)
		cmd.Dir, cmd.Env = "/", []string{}
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		cmd.ExtraFiles = []*os.File{f, filter}
		return cmd.Run()
	case args[0] == "forward" && len(args) == 2:
		inherited := os.NewFile(3, "loopback-listener")
		if inherited == nil {
			return errors.New("missing sandbox listener")
		}
		ln, err := net.FileListener(inherited)
		inherited.Close() // net.FileListener's copy is close-on-exec.
		if err != nil {
			return err
		}
		defer ln.Close()
		if ln.Addr().Network() != "tcp" || ln.Addr().String() != addr {
			return errors.New("expected the designated IPv4 loopback listener")
		}
		app := exec.Command("/app", "--hum-local", args[1], "1")
		app.Stdin, app.Stdout, app.Stderr, app.Env = os.Stdin, os.Stdout, os.Stderr, []string{}
		if err := app.Start(); err != nil {
			return err
		}
		done, failed := make(chan error, 1), make(chan error, 1)
		go func() { done <- app.Wait() }()
		go func() { failed <- accept(ln, addr) }()
		select {
		case err := <-done:
			return err
		case err := <-failed:
			app.Process.Kill()
			<-done
			return err
		}
	default:
		return errors.New("invalid sandbox-relay invocation")
	}
}

func accept(ln net.Listener, addr string) error {
	slots := make(chan struct{}, 32)
	startup := time.Now().Add(2 * time.Second)
	for {
		slots <- struct{}{}
		client, err := ln.Accept()
		if err != nil {
			return fmt.Errorf("accept loopback: %w", err)
		}
		go func() {
			defer func() { <-slots }()
			defer client.Close()
			var server net.Conn
			for {
				conn, err := net.DialTimeout("tcp4", addr, time.Second)
				if err == nil {
					server = conn
					break
				}
				if !errors.Is(err, syscall.ECONNREFUSED) || !time.Now().Before(startup) {
					return
				}
				time.Sleep(20 * time.Millisecond)
			}
			defer server.Close()
			finished := make(chan struct{})
			go func() {
				io.Copy(server, client)
				server.(*net.TCPConn).CloseWrite()
				close(finished)
			}()
			io.Copy(client, server)
			client.(*net.TCPConn).CloseWrite()
			// A peer that keeps its send side open after the response ended
			// must not occupy one of the forwarding slots forever.
			client.SetReadDeadline(time.Now().Add(15 * time.Second))
			<-finished
		}()
	}
}
