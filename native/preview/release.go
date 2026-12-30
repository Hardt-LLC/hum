package preview

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
)

// CheckPackage is the launcher's internal artifact check, never a source
// verdict. It inspects the copy about to go into the archive or image, not a
// previous preview, a watcher candidate, or a second build of the project.
func CheckPackage(args []string, bundledSQLite bool) error {
	if len(args) != 1 || !filepath.IsAbs(args[0]) || filepath.Base(args[0]) != "app" {
		return errors.New("expected a staged inbox package")
	}
	candidate := args[0]
	if info, err := os.Lstat(candidate); err != nil || !info.Mode().IsRegular() || info.Mode()&0111 == 0 {
		return errors.New("expected an executable inbox package")
	}
	pkg := "app"
	if _, err := os.Stat("host/new-native.sh"); err == nil {
		pkg = "examples/triage"
	}
	return checkPackage(pkg, func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		app := launcher(ctx, "worker", pkg)
		app.Env = append(app.Env, "HUM_CANDIDATE="+candidate)
		if bundledSQLite {
			// The release CLI already includes the isolated, in-memory driver.
			// Never build or download another one to check the same app.
			self, err := os.Executable()
			if err != nil {
				return nil, nil, err
			}
			return app, cleanCommand(ctx, self, "starter-worker", "sqlite"), nil
		}
		db, err := projectDatabase(ctx)
		return app, db, err
	})
}

// CheckLocalPackage is for the separate Linux SDK. Execute the exact open
// file that deploymentTar reads, without involving any project launcher.
func CheckLocalPackage(file *os.File, sqlite string) error {
	return checkPackage("app", func(ctx context.Context) (*exec.Cmd, *exec.Cmd, error) {
		app := cleanCommand(ctx, "/proc/self/fd/3")
		app.ExtraFiles = []*os.File{file}
		return app, cleanCommand(ctx, sqlite, "preview"), nil
	})
}

func checkPackage(pkg string, workers func(context.Context) (*exec.Cmd, *exec.Cmd, error)) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	var report Report
	err := (Starter{Result: &report}).serve(ctx, pkg, true, workers)
	// stdout belongs to the pack command. No approval input or worker output
	// is echoed; only the public preview report can reach the build log.
	if outputErr := json.NewEncoder(os.Stderr).Encode(report); outputErr != nil {
		return outputErr
	}
	if err != nil {
		return err
	}
	if !report.OK || report.AccessReview != "within_policy" || report.PrivacyReview != "sampled" {
		return errors.New("missing inbox access or privacy verdict; package not approved")
	}
	return ctx.Err()
}
