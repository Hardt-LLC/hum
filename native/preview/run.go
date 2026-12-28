// Package preview runs the app and its database in two separate workers. The
// native HTTP host accepts no external requests until the actual router passes.
package preview

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func Run(args []string) error {
	checkOnly := len(args) == 1 && args[0] == "--check"
	if !checkOnly && len(args) != 0 {
		return errors.New("usage: hum preview [--check]")
	}
	pkg := "app"
	if _, err := os.Stat("host/new-native.sh"); err == nil {
		pkg = "examples/triage"
	} else if _, err := os.Stat("host/preview.sh"); err != nil {
		return errors.New("private preview requires a Triage project; use hum new --triage inbox")
	}
	// Never substitute a stale build, a watcher candidate, or a caller-selected
	// worker. Keep check-only stdout a single machine-readable verdict.
	for _, action := range []string{"audit", "build"} {
		cmd := exec.Command("./hum", action, pkg)
		cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
		for _, item := range os.Environ() {
			if !strings.HasPrefix(item, "HUM_WATCH_DIR=") && !strings.HasPrefix(item, "HUM_CANDIDATE=") {
				cmd.Env = append(cmd.Env, item)
			}
		}
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("preview stopped at %s; no previous build was used", action)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	return serve(ctx, pkg, checkOnly, func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		// Prepare the immutable driver image before starting the frame deadline.
		// Local Linux and sandboxed builds use a separately installed driver.
		prepare := exec.CommandContext(ctx, "./hum", "preview-db", "prepare")
		prepare.Stderr = os.Stderr
		image, err := prepare.Output()
		return launcher(ctx, "worker", pkg), launcher(ctx, "preview-db", strings.TrimSpace(string(image))), err
	})
}

// Starter keeps the database worker separate from the application interpreter.
// Program is nil for the bundled app, otherwise an open checked verdict descriptor.
type Starter struct {
	Executable string
	Program    *os.File
}

func (s Starter) worker(ctx context.Context, name string) *exec.Cmd {
	var inputs []*os.File
	if s.Program != nil && name != "sqlite" {
		name, inputs = "verdict", []*os.File{s.Program}
	}
	cmd := exec.CommandContext(ctx, s.Executable, "starter-worker", name)
	cmd.ExtraFiles = inputs
	cmd.Env = []string{}
	cmd.Dir = "/"
	return cmd
}

// Inbox runs both fixed workers without looking up a project executable.
func (s Starter) Inbox(ctx context.Context, pkg string, checkOnly bool) error {
	return serve(ctx, pkg, checkOnly, func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		return s.worker(ctx, "native-triage"), s.worker(ctx, "sqlite"), nil
	})
}

func serve(parent context.Context, pkg string, checkOnly bool, workers func(context.Context) (*exec.Cmd, *exec.Cmd, error)) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	e := engine{ctx: ctx, cancel: cancel}
	report := Report{Failed: "starting the inbox with temporary accounts"}
	stop := func() error {
		if checkOnly {
			if err := json.NewEncoder(os.Stdout).Encode(report); err != nil {
				return err
			}
		}
		if report.OK {
			return nil
		}
		return fmt.Errorf("preview stopped: could not verify %s. %s Do not bypass sign-in", report.Failed, report.Reason)
	}
	css, err := stylesheet(pkg)
	if err != nil {
		return stop()
	}
	app, db, err := workers(ctx)
	if err != nil {
		return stop()
	}
	e.db, err = startProcess(db)
	if err != nil {
		return stop()
	}
	defer e.db.close()
	e.app, err = startProcess(app)
	if err != nil {
		return stop()
	}
	defer e.app.close()
	routes, err := e.init()
	if err != nil {
		return stop()
	}
	const internal = "hum-4317.localhost:4317"
	report = Check(pkg, routes, probe(e.handler(internal, css), internal))
	if !report.OK || checkOnly {
		return stop()
	}
	if ctx.Err() != nil {
		return errWorker
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	host := fmt.Sprintf("hum-%d.localhost:%d", port, port)
	// The checked worker stays alive. The probe's temporary accounts and
	// cookies are not registered in the browser's session store.
	srv := http.Server{Handler: e.handler(host, css), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 30 * time.Second,
		MaxHeaderBytes: 16384, ErrorLog: log.New(io.Discard, "", 0)}
	fmt.Printf("Sample inbox checks passed (%d workspace reads, %d writes):\n", len(report.WorkspaceReads), len(report.WorkspaceWrites))
	for _, check := range report.Checks {
		fmt.Println("  -", check)
	}
	fmt.Printf("Create a throwaway account. Use sample data only. Ctrl+C discards this preview.\nhttp://%s/_hum/session?signup\n", host)
	closed := make(chan struct{})
	go func() {
		<-ctx.Done()
		srv.Close()
		close(closed)
	}()
	err = srv.Serve(listener)
	cancel()
	<-closed
	if !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	if parent.Err() == nil {
		return errWorker
	}
	return nil
}

// Command builds and runs the same sources as the installed CLI when working
// from a source checkout or an independently downloaded native starter.
func Command() {
	if err := Run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "hum:", err)
		os.Exit(1)
	}
}
