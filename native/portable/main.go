// Built by site/publisher with the same safe archive reader as the Linux
// toolchain CLI. Only the publisher assembles bundle/.
package main

import (
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"hum/check"
	"hum/packages"
	"hum/preview"
	"hum/relay"
)

//go:embed bundle
var bundle embed.FS

var version string

// The fast, standard-library-only source tests do not package Rattle apps.
var starterCommand func([]string) (bool, error)
var checkPreview func(check.Request) (bool, int)

const usage = `hum new --list
hum new [--native] [--STARTER] [--ci] [--dry-run] DIRECTORY
hum new --hosted [--STARTER] [--postgres] [--ci] [--dry-run] DIRECTORY
hum verify hum-STARTER.tar.gz
hum upgrade [--apply] [--json]    Preview framework updates; only --apply writes
hum doctor [--native | --vm | --mac | --mac-native] [--json]
hum doctor --json [--offline]    Diagnose development without running the app
hum check [package] --json [--vm | --mac | --mac-native] [--fresh]
hum dev | watch | build | check | test | audit | routes | openapi | pack
hum preview [--check]
hum package {search|versions|install|update|list|status|verify|restore} ...
hum toolchain install | status
hum generate resource NAME FIELD:TYPE... [--native] [--ci] [--dry-run]
hum generate models NAME SCHEMA.json [--native] [--admin] [--ci] [--dry-run]
hum generate models NAME SCHEMA.json [--native] --update [--check|--plan-json|--apply]
hum generate --hosted {resource|models} ...    (legacy Node.js host)
hum account list FILE | id USER FILE | {add|rotate|roles|remove} USER FILE [--roles LIST]
hum --version

Start a private team inbox: hum new --triage inbox
Inside a trusted native project run hum dev. Check build prerequisites with ./hum doctor.`

func main() {
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, errIncomplete) {
			os.Exit(2)
		}
		if errors.Is(err, packages.ErrStatus) || errors.Is(err, errDiagnosis) {
			os.Exit(1)
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() > 0 {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "hum:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) != 0 && args[0] == "upgrade" {
		return upgrade(args[1:])
	}
	if check.Requested(args) {
		r, ok := check.Parse(args[1:])
		if !ok {
			return checkStatus(check.Usage())
		}
		if checkPreview != nil {
			if handled, status := checkPreview(r); handled {
				return checkStatus(status)
			}
		}
		if err := project(); err != nil {
			return checkStatus(check.Blocked("", "none", "project_required", "A native project is required.", "Run inside a trusted native project with a regular launcher and app/src/main.rt."))
		}
		return checkStatus(r.Project())
	}
	if starterCommand != nil && len(args) != 0 {
		if handled, err := starterCommand(args); handled {
			return err
		}
	}
	switch {
	case len(args) == 0 || len(args) == 1 && (args[0] == "-h" || args[0] == "--help"):
		fmt.Println(usage)
		if starterCommand != nil {
			fmt.Println("Unchanged starters: hum dev --offline | hum preview --offline [--check] (Triage)")
			fmt.Println("Quick counter or inbox check: hum test changed [--plan] [--json] [--offline | --vm | --mac | --mac-native]")
			fmt.Println("Inbox checks require independent HUM_APPROVED_ACCESS approval for sharing custom routes.")
			fmt.Println("Counter or inbox: dev, watch and preview choose an installed compiler (--mac-native, --mac, then --vm). No automatic downloads.")
			fmt.Println("Install once: hum toolchain install --vm | hum doctor --vm")
			fmt.Println("Local VM: hum build --vm | hum dev --vm | hum preview --vm [--check] (Triage)")
			fmt.Println("Apple Silicon (experimental): use --mac-native for macOS ARM64 or --mac for Linux x86-64 in place of --vm")
			fmt.Println("VM and Mac: dev and watch rebuild on save and reload browser pages. Each rebuild resets preview data and accounts.")
			fmt.Println("Add --fresh to build, dev, watch or preview to skip reading and writing the build cache")
			fmt.Println("Extract bundled runtime notices: hum licenses DIRECTORY")
		}
	case slices.Equal(args, []string{"--version"}):
		fmt.Println(version)
	case args[0] == "new":
		return start(args[1:])
	case args[0] == "verify" && len(args) == 2:
		return verify(args[1])
	case args[0] == "package":
		return packages.Run(args[1:])
	case args[0] == "preview":
		if err := project(); err != nil {
			return err
		}
		return preview.Run(args[1:])
	case args[0] == "toolchain":
		return setup(args[1:])
	case args[0] == "sandbox-relay":
		return relay.Run(args[1:])
	case args[0] == "check-inbox-package":
		return preview.CheckPackage(args[1:], starterCommand != nil)
	case args[0] == "unpack-build":
		return unpackBuild(args[1:], os.Stdin)
	case args[0] == "generate" || args[0] == "doctor" || args[0] == "account":
		if err := setCLI(); err != nil {
			return err
		}
		err := tools(args)
		var exit *exec.ExitError
		if args[0] == "doctor" && slices.Contains(args, "--json") && err != nil && !errors.As(err, &exit) {
			return writeDiagnosis(os.Stdout, "none", "preflight_unavailable", "Check temporary directory permissions and the installed CLI.")
		}
		return err
	case slices.Contains([]string{"dev", "watch", "build", "check", "test", "audit", "serve", "native", "routes", "openapi", "fmt", "pack", "release", "migrate", "pg-tunnel"}, args[0]):
		if err := project(); err != nil {
			return err
		}
		return syscall.Exec("./hum", append([]string{"./hum"}, args...), os.Environ())
	default:
		return errors.New("use hum --help for commands; run ./hum inside a trusted project")
	}
	return nil
}

func setCLI() error {
	path, err := os.Executable()
	if err != nil {
		return err
	}
	return os.Setenv("HUM_CLI", path)
}

// Only explicit project commands may invoke the trusted project's launcher.
// Doctor can inspect preview inputs, but never executes the project launcher.
func project() error {
	for _, path := range []string{"hum", "host/native.sh", "app/src/main.rt"} {
		if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
			return errors.New("run inside a trusted native project; start with hum new my-app")
		}
	}
	return setCLI()
}

func start(args []string) error {
	if slices.Equal(args, []string{"--list"}) {
		fmt.Println("--native (default, no Node): counter, or --" + strings.Join(variants, " --"))
		fmt.Println("--hosted (legacy Node.js host): counter or the same starters except --roster")
		return nil
	}
	invalid := errors.New("usage: hum new [--native|--hosted] [--STARTER] [--ci] [--dry-run] DIRECTORY; --postgres requires --hosted; see hum new --list")
	if len(args) == 0 || args[len(args)-1] == "" || strings.HasPrefix(args[len(args)-1], "-") {
		return invalid
	}
	dest := args[len(args)-1]
	native := true
	var explicit, ci, postgres, dry bool
	var starter string
	for i, opt := range args[:len(args)-1] {
		switch {
		case opt == "--native" && !explicit:
			explicit = true
		case opt == "--hosted" && i == 0:
			native, explicit = false, true
		case opt == "--ci" && !ci:
			ci = true
		case opt == "--postgres" && !postgres:
			postgres = true
		case opt == "--dry-run" && !dry:
			dry = true
		case starter == "" && strings.HasPrefix(opt, "--") && slices.Contains(variants, opt[2:]):
			starter = opt[2:]
		default:
			return invalid
		}
	}
	if !native && starter == "roster" || postgres && (native || !slices.Contains([]string{"api", "sql", "jobs", "fieldnotes", "oncall", "triage"}, starter)) {
		return invalid
	}
	name, workflow := starter, "ci.yml"
	if native {
		name, workflow = strings.TrimSuffix("native-"+starter, "-"), "native-ci.yml"
	} else if name == "" {
		name = "starter"
	}
	f, err := bundle.Open("bundle/hum-" + name + ".tar.gz")
	if err != nil {
		return err
	}
	defer f.Close()
	// Publish with the caller's permissions only once every file is in place.
	mask := syscall.Umask(0077)
	syscall.Umask(mask)
	finish := func(root *os.Root) error {
		if ci {
			if err := extra(root, workflow, ".github/workflows/hum.yml"); err != nil {
				return err
			}
		}
		if postgres {
			for _, file := range []string{"package.json", "package-lock.json"} {
				if err := extra(root, file, "host/"+file); err != nil {
					return err
				}
			}
		}
		return root.Chmod(".", 0755&^fs.FileMode(mask))
	}
	if err := createConfigured(dest, dry, f, io.Discard, finish); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("destination already exists: %s", dest)
		}
		return err
	}
	if dry {
		fmt.Printf("Would create %s from %s. No files written.\n", dest, name)
	} else {
		fmt.Printf("Created %s from %s (%s).\n", dest, name, version)
	}
	if starterCommand != nil && (name == "native" || name == "native-triage") {
		fmt.Println("Inside the new folder, run hum dev. It uses an installed preview compiler or the unchanged starter. No automatic downloads.")
		if name == "native-triage" {
			fmt.Println("Open that folder in your coding agent. Read AGENTS.md and use sample data only.")
		}
		return nil
	}
	switch name {
	case "triage", "native-triage":
		fmt.Println("Open that folder in your coding agent. Use sample data. Run ./hum doctor, then ./hum preview for a disposable private inbox.")
	case "native-fieldnotes":
		fmt.Println("Configure native sign-in and storage. See https://hardt-llc.github.io/hum/docs/fieldnotes.html#native")
	case "relay":
		fmt.Println("Inside the project run ./hum doctor, then ./hum add websocket and HUM_PAGE_SCRIPT=\"$PWD/app/app.js\" ./hum watch.")
	case "fieldnotes":
		fmt.Println("Inside the project run ./hum doctor, then HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum watch.")
	case "oncall":
		fmt.Println("Inside the project run ./hum doctor, then HUM_VISITS=1 ./hum watch.")
	default:
		fmt.Println("Inside the project run ./hum doctor, then ./hum dev. Use ./hum audit for an offline source check.")
	}
	if native && slices.Contains([]string{"api", "sql", "jobs", "oncall", "roster"}, starter) {
		fmt.Println("Before starting, configure native keys and storage. See https://hardt-llc.github.io/hum/docs/native.html#sqlite")
	}
	if postgres {
		fmt.Println("For PostgreSQL run npm ci --prefix host --ignore-scripts and set HUM_DATABASE. Private preview always uses disposable SQLite.")
	}
	return nil
}

func extra(root *os.Root, file, dest string) error {
	b, err := bundle.ReadFile("bundle/" + file)
	if err != nil {
		return err
	}
	if err := root.MkdirAll(filepath.Dir(dest), 0755); err != nil {
		return err
	}
	f, err := root.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	return errors.Join(err, f.Close())
}

// Compare against this build, never a manifest provided by the download.
func verify(path string) error {
	name := filepath.Base(path)
	if !strings.HasPrefix(name, "hum-") || !strings.HasSuffix(name, ".tar.gz") {
		return errors.New("expected the original hum-STARTER.tar.gz filename")
	}
	want, err := bundle.Open("bundle/" + name)
	if err != nil {
		return errors.New("unknown starter for this version of Hum")
	}
	defer want.Close()
	dir, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	got, err := regular(dir, name)
	if err != nil {
		return err
	}
	defer got.Close()
	a, b := sha256.New(), sha256.New()
	n, err := io.Copy(a, want)
	if err != nil {
		return err
	}
	if _, err := io.Copy(b, io.LimitReader(got, n+1)); err != nil {
		return err
	}
	if !slices.Equal(a.Sum(nil), b.Sum(nil)) {
		return fmt.Errorf("starter does not match Hum %s; do not open or run it", version)
	}
	fmt.Printf("Verified %s against Hum %s (%x).\n", name, version, a.Sum(nil))
	return nil
}

// Keep the framework's database generators and diagnostics shared with ./hum.
// Never search the user's current directory for a launcher or installed sources.
func tools(args []string) error {
	f, err := bundle.Open("bundle/tools.tar.gz")
	if err != nil {
		return err
	}
	defer f.Close()
	dir, err := os.MkdirTemp("", "hum-tools-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	dir, err = filepath.Abs(dir)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := unpack(root, f, nil); err != nil {
		return err
	}
	cmd := exec.Command("/bin/bash", append([]string{filepath.Join(dir, "hum")}, args...)...)
	cmd.Stdout = os.Stdout
	if args[0] == "doctor" && slices.Contains(args, "--json") {
		// Never load a startup hook or a relative tool from the project.
		cmd.Dir = dir
		cmd.Env = slices.DeleteFunc(cmd.Environ(), func(v string) bool {
			return strings.HasPrefix(v, "BASH_ENV=") || strings.HasPrefix(v, "BASH_FUNC_") ||
				strings.HasPrefix(v, "SHELLOPTS=") || strings.HasPrefix(v, "CDPATH=")
		})
	} else {
		cmd.Stdin, cmd.Stderr = os.Stdin, os.Stderr
	}
	return cmd.Run()
}
