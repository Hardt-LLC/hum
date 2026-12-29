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
	"slices"
	"syscall"
	"time"

	"hum/check"
	"hum/packages"
	"hum/preview"
	"hum/sqlite"
)

const usage = "usage: hum new [--native] [--STARTER] [--dry-run] NAME | new --list | doctor [--json] | build | check [--json] | test | pack DEST | dev [PORT] | serve [PORT] | preview [--check] | routes [--json] | openapi | migrate [--manifest|--plan|--status|--check] | backup FILE | restore FILE | account ... | package ... | --version"

func main() {
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, errIncomplete) {
			os.Exit(2)
		}
		if errors.Is(err, packages.ErrStatus) || errors.Is(err, errDiagnosis) {
			os.Exit(1)
		}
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
	if check.Requested(args) {
		r, ok := check.Parse(args[1:])
		if !ok || r.Target != "" || r.Fresh || r.Package != "" && r.Package != "app" {
			return checkStatus(check.Usage())
		}
		log := check.NewLog("app", "local")
		err := checkedBuild(true, func(cmd *exec.Cmd) error {
			cmd.Stdout, cmd.Stderr = log, log
			return cmd.Run()
		}, publishApp)
		return checkStatus(log.Finish(err, false))
	}
	cmd := args[0]
	args = args[1:]
	switch cmd {
	case "--version":
		if len(args) != 0 {
			return errors.New(usage)
		}
		fmt.Println("v0.1.0-alpha.34")
		return nil
	case "--help", "help":
		if len(args) != 0 {
			return errors.New(usage)
		}
		fmt.Println(usage)
		return nil
	case "account":
		return account(args)
	case "package":
		return packages.Run(args)
	case "preview", "check-inbox-package":
		dir, err := os.Executable()
		if err != nil {
			return err
		}
		if _, configured := os.LookupEnv("HUM_SANDBOX_SQLITE"); !configured {
			if err := os.Setenv("HUM_SANDBOX_SQLITE", filepath.Join(filepath.Dir(dir), "hum-sqlite")); err != nil {
				return err
			}
		}
		if cmd == "check-inbox-package" {
			return preview.CheckPackage(args, false)
		}
		return preview.Run(args)
	case "doctor":
		if len(args) == 0 || slices.Equal(args, []string{"--json"}) {
			return doctor(os.Stdout, len(args) != 0)
		}
		if slices.Contains(args, "--json") {
			return writeDiagnosis(os.Stdout, "none", "usage", "Use hum doctor --json for the local Linux toolchain.")
		}
		return errors.New(usage)
	case "build", "check", "test":
		if len(args) != 0 {
			return errors.New(usage)
		}
		if cmd == "test" {
			return checkedBuild(true, runBazel, testProject)
		}
		return checkedBuild(cmd == "check", runBazel, publishApp)
	case "pack":
		if len(args) != 1 || args[0] == "" {
			return errors.New(usage)
		}
		return pack(args[0])
	case "backup", "restore":
		if len(args) != 1 || args[0] == "" {
			return errors.New(usage)
		}
		return snapshot(cmd, args[0])
	case "new", "dev", "serve", "routes", "openapi", "migrate":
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
	case "serve", "dev":
		if len(args) == 0 {
			arg = "4317"
		}
		if _, err := number("port", arg, 65535); err != nil {
			return err
		}
		if cmd == "dev" {
			return dev(arg)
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
		if len(args) == 1 && arg != "--manifest" && arg != "--plan" && arg != "--status" && arg != "--check" {
			return errors.New(usage)
		}
	}
	cwd, err := physicalCWD()
	if err != nil {
		return err
	}
	name := "app"
	if cmd == "serve" {
		name, err = serveAppName(os.Args[0])
		if err != nil {
			return err
		}
	}
	app := filepath.Join(cwd, ".hum/bin/app", name)
	if err := requireExecutable(app); err != nil {
		return fmt.Errorf("build the app first with hum build: %w", err)
	}
	// Never hand a security-sensitive command to an older binary that might
	// ignore its arguments. The app parses its own environment and arguments.
	if err := probeNative(app, "command"); err != nil {
		return err
	}
	argv := append([]string{app, cmd}, args...)
	if cmd == "serve" || cmd == "migrate" && arg != "--manifest" {
		if cmd == "serve" {
			if keys, set := os.LookupEnv("HUM_NATIVE_KEYS"); set {
				if err := privatePath(keys, false); err != nil {
					return fmt.Errorf("HUM_NATIVE_KEYS: %w", err)
				}
			}
		}
		if dir, set := os.LookupEnv("HUM_NATIVE_SQLITE"); set {
			if err := privatePath(dir, true); err != nil {
				return fmt.Errorf("HUM_NATIVE_SQLITE: %w", err)
			}
			if arg == "" {
				arg = "--apply"
			}
			syscall.Umask(0077)
			code, err := sqlite.Local(dir, []string{app, "--hum-sqlite", cmd, arg})
			if err != nil {
				return err
			}
			os.Exit(code)
		}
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
