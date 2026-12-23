// Command hum runs the native Linux project workflow without a shell.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"hum/sqlite"
)

const usage = "usage: hum new --native [--STARTER] [--dry-run] NAME | new --list | build | check | serve [PORT] | routes [--json] | openapi | migrate [--manifest|--status|--check] | account ... | --version; use the project launcher for other commands"

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "hum:", err)
		var child *exec.ExitError
		if errors.As(err, &child) {
			if status, ok := child.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				os.Exit(128 + int(status.Signal()))
			}
			os.Exit(child.ExitCode())
		}
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	cmd := args[0]
	args = args[1:]
	switch cmd {
	case "--version":
		if len(args) != 0 {
			return errors.New(usage)
		}
		fmt.Println("v0.1.0-alpha.25")
		return nil
	case "--help", "help":
		if len(args) != 0 {
			return errors.New(usage)
		}
		fmt.Println(usage)
		return nil
	case "account":
		return account(args)
	case "build", "check":
		if len(args) != 0 {
			return errors.New(usage)
		}
		return build(cmd == "check")
	case "new", "serve", "routes", "openapi", "migrate":
	default:
		return errors.New(usage)
	}
	if cmd == "new" {
		self, err := os.Executable()
		if err != nil {
			return err
		}
		self, err = filepath.EvalSymlinks(self)
		if err != nil {
			return err
		}
		return newProject(filepath.Dir(self), args)
	}
	arg := ""
	if len(args) > 1 {
		return errors.New(usage)
	}
	if len(args) == 1 {
		arg = args[0]
	}
	switch cmd {
	case "serve":
		if len(args) == 0 {
			arg = "4317"
		}
		if _, err := number("port", arg, 65535); err != nil {
			return err
		}
	case "routes":
		if len(args) != 0 && arg != "--json" {
			return errors.New(usage)
		}
	case "openapi":
		if len(args) != 0 {
			return errors.New(usage)
		}
	case "migrate":
		if len(args) == 0 {
			arg = "apply"
		} else {
			switch arg {
			case "--manifest", "--status", "--check":
				arg = strings.TrimPrefix(arg, "--")
			default:
				return errors.New(usage)
			}
		}
	}
	var s settings
	if cmd == "serve" || cmd == "migrate" && arg != "manifest" {
		env := os.Environ()
		if cmd == "migrate" {
			// An offline migration needs storage, not listener credentials.
			storage := env[:0]
			for _, setting := range env {
				if strings.HasPrefix(setting, "HUM_NATIVE_SQLITE=") || strings.HasPrefix(setting, "HUM_NATIVE_PG_PORT=") || strings.HasPrefix(setting, "HUM_DATABASE=") {
					storage = append(storage, setting)
				}
			}
			env = storage
		}
		var err error
		s, err = parseRuntime(env)
		if err != nil {
			return err
		}
	}
	cwd, err := physicalCWD()
	if err != nil {
		return err
	}
	app := filepath.Join(cwd, ".hum/bin/app/app")
	if err := requireExecutable(app); err != nil {
		return fmt.Errorf("build the app first with hum build: %w", err)
	}
	dir, argv, err := s.invocation(cmd, arg)
	if err != nil {
		return err
	}
	if err := probeNative(app, "local"); err != nil {
		return err
	}
	if s["KEYS"] != "" {
		capability := "keys"
		if s["SESSION_TTL"] != "" || s["RATE_LIMIT"] != "" {
			capability = "auth"
		}
		if err := probeNative(app, capability); err != nil {
			return err
		}
	}
	argv = append([]string{app}, argv...)
	if dir != "" {
		syscall.Umask(0077)
		code, err := sqlite.Local(dir, argv)
		if err != nil {
			return err
		}
		os.Exit(code)
	}
	return syscall.Exec(app, argv, os.Environ())
}

func requireExecutable(name string) error {
	r, err := physicalDir(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer r.Close()
	st, err := r.Lstat(filepath.Base(name))
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 || st.Size() == 0 {
		return fmt.Errorf("expected a regular executable: %s", name)
	}
	return nil
}

type probeOutput struct{ buf bytes.Buffer }

func (w *probeOutput) Write(p []byte) (int, error) {
	if len(p) > 64-w.buf.Len() {
		return 0, errors.New("unexpected native probe output")
	}
	return w.buf.Write(p)
}

func probeNative(app, capability string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, app, "--hum-probe-native-"+capability)
	cmd.WaitDelay = time.Second
	var out probeOutput
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil || out.buf.String() != "hum-native-"+capability+"-v1\n" {
		return fmt.Errorf("app did not confirm the native %s protocol; rebuild with Native::from_args()", capability)
	}
	return nil
}
