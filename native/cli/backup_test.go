package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSnapshotTermination(t *testing.T) {
	if os.Getenv("HUM_TEST_SIGNAL_SNAPSHOT") == "1" {
		if err := snapshot("restore", "snapshot"); !errors.Is(err, context.Canceled) {
			t.Fatalf("SIGTERM: %v", err)
		}
		return
	}
	project, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	appDir := filepath.Join(project, ".hum/bin/app")
	state := filepath.Join(project, "state")
	if err := os.MkdirAll(appDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(state, 0700); err != nil {
		t.Fatal(err)
	}
	const script = `#!/bin/sh
case "$1" in
--hum-probe-native-local) printf 'hum-native-local-v1\n';;
--hum-migrate) kill -TERM "$PPID"; exec /bin/sleep 30;;
*) exit 2;;
esac
`
	if err := os.WriteFile(filepath.Join(appDir, "app"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, exe, "-test.run=^TestSnapshotTermination$")
	child.Dir = project
	child.Env = []string{"HUM_TEST_SIGNAL_SNAPSHOT=1", "HUM_NATIVE_SQLITE=" + state}
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("interrupted CLI: %v: %s", err, out)
	}
}

func TestSnapshotManifestBound(t *testing.T) {
	dir := t.TempDir()
	app := filepath.Join(dir, "app")
	for _, tc := range []struct {
		script string
		valid  bool
	}{
		{`[ "$#" = 2 ] && [ "$1" = --hum-migrate ] && [ "$2" = manifest ] || exit 2; printf '[]\n'`, true},
		{`printf '[]\n'; exit 23`, false},
		{`printf '%070000d\n' 0`, false},
	} {
		if err := os.WriteFile(app, []byte("#!/bin/sh\n"+tc.script+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		b, err := snapshotManifest(context.Background(), app)
		if tc.valid && (err != nil || string(b) != "[]\n") || !tc.valid && err == nil {
			t.Fatalf("unexpected manifest %d bytes, %v", len(b), err)
		}
	}
}
