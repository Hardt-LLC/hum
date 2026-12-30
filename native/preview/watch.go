package preview

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
)

// liveSite owns the loopback address across builds. A worker holds its private
// executable and data until every request admitted to that revision has left.
type liveSite struct {
	host    string
	mu      sync.RWMutex
	app     http.Handler
	version string
	changed chan struct{}
	waiters chan struct{}
}

func newLiveSite() *liveSite {
	// Leave HTTP/1.1 connections free for navigation, styles and the app.
	return &liveSite{changed: make(chan struct{}), waiters: make(chan struct{}, 4)}
}

func (s *liveSite) set(app http.Handler, version string) {
	s.mu.Lock()
	s.app, s.version = app, version
	if version != "" {
		close(s.changed)
		s.changed = make(chan struct{})
	}
	s.mu.Unlock()
}

var errSuperseded = errors.New("sources changed during preview checks")

const watchPoll = 100 * time.Millisecond

// Watch gives each stable snapshot its own build, worker and disposable state.
// Neither a failed first check nor a missing compiler opens a TCP port. After
// startup only the reload control and a 503 page survive a failed revision.
// A poll reports both content identity and observed writes. A full scan
// independently verifies the content before startup and at handoff.
func Watch(ctx context.Context, port int, inbox bool, scan func(full bool) (id [32]byte, touched bool, err error), run func(context.Context, Starter) error) error {
	site := newLiveSite()
	var server *http.Server
	served := make(chan error, 1)
	listen := func() error {
		if inbox {
			port = 0
		}
		ln, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(port))
		if err != nil {
			return err
		}
		site.host = ln.Addr().String()
		if inbox {
			n := ln.Addr().(*net.TCPAddr).Port
			site.host = fmt.Sprintf("hum-%d.localhost:%d", n, n)
		}
		server = &http.Server{Handler: protectHTTP(site), DisableGeneralOptionsHandler: true,
			BaseContext:       func(net.Listener) context.Context { return ctx },
			ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 35 * time.Second,
			IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384, ErrorLog: log.New(io.Discard, "", 0)}
		go func() { served <- server.Serve(ln) }()
		return nil
	}
	// Only the running revision creates the listener. Join it before reading
	// server or letting another revision take ownership.
	var done chan error
	var cancel context.CancelFunc
	stop := func() {
		if done != nil {
			cancel()
			<-done
			done = nil
		}
	}
	defer func() {
		stop()
		if server != nil {
			server.Close()
		}
	}()
	start := func(id [32]byte) {
		var revision context.Context
		revision, cancel = context.WithCancel(ctx)
		done = make(chan error, 1)
		go func() {
			app := Starter{attach: func(worker context.Context, built [32]byte, handler func(string) http.Handler) (func(), error) {
				// The inbox preflight can outlast a save. Recheck the source
				// and expectations after it, not just after compilation.
				if now, _, err := scan(true); err != nil {
					return nil, err
				} else if now != id || built != id {
					return nil, errSuperseded
				}
				if worker.Err() != nil {
					return nil, errWorker
				}
				first := server == nil
				if first {
					if err := listen(); err != nil {
						return nil, err
					}
				}
				site.set(handler(site.host), rand.Text())
				if first {
					path := "/"
					if inbox {
						path = "/_hum/session?signup"
					}
					fmt.Fprintln(os.Stderr, "Watching for edits. Each rebuild resets preview data and accounts. Ctrl+C stops the server.")
					fmt.Printf("http://%s%s\n", site.host, path)
				} else {
					fmt.Fprintln(os.Stderr, "Checked update ready. Reloading development pages.")
				}
				return func() { site.set(nil, "") }, nil
			}}
			done <- run(revision, app)
		}()
	}
	// Reject an unrelated working directory before starting the file watcher.
	previous, _, err := scan(true)
	if err != nil {
		return err
	}
	start(previous)
	known, pending := true, false
	timer := time.NewTimer(watchPoll)
	defer timer.Stop()
	failed := func(err error) {
		site.set(nil, "failed")
		fmt.Fprintln(os.Stderr, "Preview blocked. Fix the project and save to retry:", err)
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-served:
			return err
		case err := <-done:
			cancel()
			done = nil
			if ctx.Err() != nil {
				return nil
			}
			if now, _, scanErr := scan(true); scanErr == nil && (now != previous || errors.Is(err, errSuperseded)) {
				known = false
				continue
			}
			if err == nil {
				err = errWorker
			}
			if server == nil {
				return err
			}
			failed(err)
		case <-timer.C:
			id, touched, err := scan(false)
			switch {
			case err != nil:
				if known {
					stop()
					failed(err)
					known, pending = false, false
				}
			case !known || id != previous:
				stop()
				site.set(nil, "")
				previous, known, pending = id, true, true
			case pending && !touched:
				// A save and undo between polls can have the same digest.
				pending = false
				fmt.Fprintln(os.Stderr, "Changes detected. Checking the latest revision.")
				start(id)
			}
			// A slow scan or worker shutdown must not consume the interval
			// between observing a change and confirming the same snapshot.
			timer.Reset(watchPoll)
		}
	}
}
