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
	"path/filepath"
	"runtime"
	"strconv"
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
	return Starter{}.serve(ctx, pkg, checkOnly, func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		db, err := projectDatabase(ctx)
		return launcher(ctx, "worker", pkg), db, err
	})
}

func projectDatabase(ctx context.Context) (*exec.Cmd, error) {
	// Prepare the immutable driver image before starting the frame deadline.
	// Local Linux and sandboxed builds use a separately installed driver.
	prepare := exec.CommandContext(ctx, "./hum", "preview-db", "prepare")
	prepare.Stderr = os.Stderr
	image, err := prepare.Output()
	return launcher(ctx, "preview-db", strings.TrimSpace(string(image))), err
}

// Starter keeps SQLite separate from the application. Use at most one of
// Program (an open checked verdict) and NativeApp (the canonical absolute path
// to the freshly built private Mach-O). Neither is needed for the bundled app.
type Starter struct {
	Executable string
	Program    *os.File
	NativeApp  string
	// A one-shot check defers reporting until its caller revalidates inputs.
	Result *Report
	// Only the installed development command keeps a listener across builds.
	Revision [32]byte
	attach   func(context.Context, [32]byte, func(string) http.Handler) (detach func(), err error)
}

// The worker gets only its own image, the system loader, and its stdio pipes.
// Pass the image path as sandbox data, not as part of the policy language.
const nativeAppPolicy = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "APP")))
(allow file-read* file-map-executable (literal (param "APP")))`

func cleanCommand(ctx context.Context, path string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = []string{}
	cmd.Dir = "/"
	return cmd
}

func (s Starter) appWorker(ctx context.Context, name string) (*exec.Cmd, error) {
	if s.NativeApp == "" {
		if s.Program == nil {
			return cleanCommand(ctx, s.Executable, "starter-worker", name), nil
		}
		cmd := cleanCommand(ctx, s.Executable, "starter-worker", "verdict")
		cmd.ExtraFiles = []*os.File{s.Program}
		return cmd, nil
	}
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" || s.Program != nil || !filepath.IsAbs(s.NativeApp) {
		return nil, errors.New("native preview requires one absolute Apple Silicon program path")
	}
	// Go opens its own files close-on-exec, but descriptors inherited by the
	// host need not have that bit set. Explicit nil slots close them in the
	// child, without altering the host or passing capabilities to the app.
	fds, err := os.ReadDir("/dev/fd")
	if err != nil {
		return nil, err
	}
	last := 2
	for _, entry := range fds {
		if n, err := strconv.Atoi(entry.Name()); err == nil && n > last {
			last = n
		}
	}
	cmd := cleanCommand(ctx, "/usr/bin/sandbox-exec", "-D", "APP="+s.NativeApp, "-p", nativeAppPolicy, s.NativeApp)
	cmd.ExtraFiles = make([]*os.File, last-2)
	return cmd, nil
}

// Inbox runs both fixed workers without looking up a project executable.
func (s Starter) Inbox(ctx context.Context, pkg string, checkOnly bool) error {
	return s.serve(ctx, pkg, checkOnly, func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		app, err := s.appWorker(ctx, "native-triage")
		if err != nil {
			return nil, nil, err
		}
		return app, cleanCommand(ctx, s.Executable, "starter-worker", "sqlite"), nil
	})
}

func (s Starter) serve(parent context.Context, pkg string, checkOnly bool, workers func(context.Context) (*exec.Cmd, *exec.Cmd, error)) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	e := engine{ctx: ctx, cancel: cancel}
	var report Report
	stop := func() error {
		if !report.OK && report.Failed == "" {
			report = workerProblem.failure("starting the inbox with temporary accounts")
		}
		if s.Result != nil {
			*s.Result = report
		} else if checkOnly {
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
	if report.OK && checkOnly {
		approval, supplied := os.LookupEnv("HUM_APPROVED_ACCESS")
		if !supplied {
			approval = "{}"
		}
		report.reviewAccess(approval)
	}
	if !report.OK || checkOnly || s.Result != nil {
		return stop()
	}
	if ctx.Err() != nil {
		return errWorker
	}
	if s.attach != nil {
		// Fresh account store for this revision; probe sessions never enter it.
		detach, err := s.attach(ctx, s.Revision, func(host string) http.Handler { return e.handler(host, css) })
		if err != nil {
			return err
		}
		defer detach()
		fmt.Fprintf(os.Stderr, "Sample inbox checks passed (%d workspace reads, %d writes). Create a throwaway account. Use sample data only.\n", len(report.WorkspaceReads), len(report.WorkspaceWrites))
		<-ctx.Done()
		if parent.Err() == nil {
			return errWorker
		}
		return nil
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
	args := os.Args[1:]
	var err error
	if len(args) > 0 && args[0] == "check-inbox-package" {
		err = CheckPackage(args[1:], false)
	} else {
		err = Run(args)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "hum:", err)
		os.Exit(1)
	}
}
