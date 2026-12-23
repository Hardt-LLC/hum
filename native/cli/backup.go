package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"hum/sqlite"
)

// The migration protocol allows 64 KiB of JSON. The CLI prints one extra LF.
// Do not buffer arbitrary stdout or wait indefinitely for a non-native app.
type manifestOutput struct{ buf bytes.Buffer }

func (w *manifestOutput) Write(p []byte) (int, error) {
	if len(p) > 65537-w.buf.Len() {
		return 0, errors.New("native migration manifest exceeds 64 KiB")
	}
	return w.buf.Write(p)
}

func snapshotManifest(parent context.Context, app string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	var out manifestOutput
	cmd := exec.CommandContext(ctx, app, "--hum-migrate", "manifest")
	cmd.WaitDelay = time.Second
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("could not read native app migration manifest: %w", err)
	}
	return out.buf.Bytes(), nil
}

func snapshot(cmd, path string) error {
	dir := os.Getenv("HUM_NATIVE_SQLITE")
	if dir == "" {
		return errors.New("set HUM_NATIVE_SQLITE to an existing private state directory")
	}
	for _, item := range os.Environ() {
		k, _, _ := strings.Cut(item, "=")
		if strings.HasPrefix(k, "HUM_NATIVE_PG_") || k == "HUM_NATIVE_SQLITE_SOCKET" || k == "HUM_NATIVE_STORE" || k == "HUM_DATABASE" || k == "HUM_MIGRATIONS_COMPAT" {
			return fmt.Errorf("%s is incompatible with offline SQLite recovery", k)
		}
	}
	if err := privatePath(dir, true); err != nil {
		return fmt.Errorf("HUM_NATIVE_SQLITE: %w", err)
	}
	if path == "" || strings.HasSuffix(path, "/") || filepath.Base(path) == "." || strings.Contains("/"+path+"/", "/../") {
		return errors.New("expected a snapshot file path without '..'")
	}
	cwd, err := physicalCWD()
	if err != nil {
		return err
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(cwd, path)
	}
	app := filepath.Join(cwd, ".hum/bin/app/app")
	if err := requireExecutable(app); err != nil {
		return fmt.Errorf("build the app first with hum build: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	defer stop()
	if err := probeNative(app, "local"); err != nil {
		return err
	}
	raw, err := snapshotManifest(ctx, app)
	if err != nil {
		return err
	}
	return sqlite.SnapshotContext(ctx, cmd, dir, path, raw)
}
