package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

var errDevChanged = errors.New("source changed during check")

const devPoll = 250 * time.Millisecond

// argv[0], set only on our re-exec, selects a private sibling of app. No
// environment override, alternate source path, or public command-line option
// changes normal serve. The child's ordinary serve checks still run unchanged.
const devChildArgv0 = "[hum dev]:"

func serveAppName(argv0 string) (string, error) {
	name, ok := strings.CutPrefix(argv0, devChildArgv0)
	if !ok {
		return "app", nil
	}
	token, ok := strings.CutPrefix(name, ".dev-")
	if !ok || token == "" || strings.Trim(token, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") != "" {
		return "", errors.New("invalid pinned development executable")
	}
	return name, nil
}

func devServeCommand(self, project, port, pin string) *exec.Cmd {
	cmd := exec.Command(self, "serve", port)
	cmd.Args[0] = devChildArgv0 + pin
	cmd.Dir, cmd.Stdout, cmd.Stderr = project, os.Stdout, os.Stderr
	return cmd
}

// The application owns the actual public loopback port; there is no second
// listener forwarding cookies, requests or WebSockets. When a revision is
// unready, the old process has been reaped and only a 503 page is available.
type devSession struct {
	page       devPage
	server     *http.Server
	serverDone chan error
	child      *devProcess
	pinPath    string
}

func (s *devSession) releaseApp() error {
	if s.child != nil {
		s.child.stop()
		s.child = nil
	}
	if s.pinPath != "" {
		if err := os.Remove(s.pinPath); err != nil {
			return err
		}
		s.pinPath = ""
	}
	return nil
}

func (s *devSession) unavailable(msg string) error {
	if err := s.releaseApp(); err != nil {
		return err
	}
	if old := s.page.message.Load(); s.server == nil || old == nil || *old != msg {
		s.page.set(msg)
		fmt.Fprintln(os.Stderr, "hum dev:", msg)
	}
	if s.server != nil {
		return nil
	}
	ln, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", s.page.port))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: &s.page, ReadHeaderTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, MaxHeaderBytes: 8192, ErrorLog: log.New(io.Discard, "", 0)}
	server.SetKeepAlivesEnabled(false)
	done := make(chan error, 1)
	s.server, s.serverDone = server, done
	go func() { done <- server.Serve(ln) }()
	return nil
}

func (s *devSession) closePage() error {
	if s.server == nil {
		return nil
	}
	err := s.server.Close()
	serveErr := <-s.serverDone // includes closing the listener, even before Serve started
	s.server, s.serverDone = nil, nil
	if !errors.Is(serveErr, http.ErrServerClosed) {
		return errors.Join(err, serveErr)
	}
	return err
}

func dev(port string) (result error) {
	project, err := physicalCWD()
	if err != nil {
		return err
	}
	for _, dir := range []string{"app", "lib"} {
		tree := filepath.Join(project, dir)
		// The child validates runtime settings; the watcher only guards its
		// own source roots from observing changing credentials or live data.
		for _, path := range []string{os.Getenv("HUM_NATIVE_SQLITE"), os.Getenv("HUM_NATIVE_KEYS")} {
			if path == tree || strings.HasPrefix(path, tree+string(os.PathSeparator)) {
				return errors.New("keep the native SQLite directory and key file outside the watched app/ and lib/ source trees")
			}
		}
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT)
	defer cancel()
	// On Linux a parent-death signal tracks the thread which started the child.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	s := &devSession{page: devPage{port: port}}
	if err := s.unavailable("Waiting to check the native project."); err != nil {
		return err
	}
	defer func() {
		result = errors.Join(result, s.releaseApp(), s.closePage())
	}()
	fmt.Fprintf(os.Stderr, "hum dev: http://127.0.0.1:%s/ (watching app/, lib/ and workspace build inputs)\n", port)
	ticker := time.NewTicker(devPoll)
	defer ticker.Stop()
	previous, next := devSnapshot{}, devSnapshot{}
	known, pending := false, true
	for {
		var childDone <-chan struct{}
		if s.child != nil {
			childDone = s.child.done
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-s.serverDone:
			s.server, s.serverDone = nil, nil
			return fmt.Errorf("diagnostics listener: %w", err)
		case <-childDone:
			msg := "Application stopped."
			if s.child.err != nil {
				msg = "Application stopped: " + s.child.err.Error() + "."
			}
			s.child = nil
			if err := s.unavailable(msg + " Check the serve output in the terminal and save a source edit to retry."); err != nil {
				return err
			}
		case <-ticker.C:
			if err := next.scan(project); err != nil {
				known, pending = false, true
				if err := s.unavailable("Cannot watch project sources: " + err.Error()); err != nil {
					return err
				}
				continue
			}
			if !known || !maps.Equal(previous, next) {
				known, pending = true, true
				previous, next = next, previous
				if err := s.unavailable("Source revision pending. Waiting for saves to settle."); err != nil {
					return err
				}
				continue
			}
			if !pending {
				continue
			}
			pending = false
			if err := s.unavailable("Checking the app with Bazel and Rattle."); err != nil {
				return err
			}
			pin := ".dev-" + rand.Text()
			output := newDevBuildLog()
			err := watchDevCheck(ctx, project, previous, func(check context.Context, current func() error) error {
				return checkedBuild(true, func(cmd *exec.Cmd) error { return runDevBuild(check, cmd, output) }, func(path string) error {
					if err := publishCurrentApp(path, pin, current); err != nil {
						return err
					}
					s.pinPath = filepath.Join(project, ".hum/bin/app", pin)
					return nil
				})
			})
			if ctx.Err() != nil {
				return nil
			}
			if errors.Is(err, errDevChanged) {
				known, pending = false, true
				if err := s.unavailable("Source changed during check. Discarded the superseded build."); err != nil {
					return err
				}
				continue
			}
			if err != nil {
				if err := s.unavailable("Check failed: " + err.Error() + ".\n" + output.detail()); err != nil {
					return err
				}
				continue
			}
			if err := s.closePage(); err != nil {
				return err
			}
			cmd := devServeCommand(self, project, port, pin)
			s.child, err = startDevProcess(cmd)
			if err != nil {
				if err := s.unavailable("Cannot launch hum serve: " + err.Error() + ". Save a source edit to retry."); err != nil {
					return err
				}
				continue
			}
			fmt.Fprintf(os.Stderr, "hum dev: starting checked app at http://127.0.0.1:%s/\n", port)
		}
	}
}
