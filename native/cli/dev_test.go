package main

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"maps"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The readiness pipe is inherited by the grandchild: EOF proves it, not
// merely the Bazel-like launcher, is no longer holding resources after cancel.
func TestDevCancelBuildTree(t *testing.T) {
	const mode = "HUM_TEST_DEV_TREE"
	switch os.Getenv(mode) {
	case "grandchild":
		signal.Ignore(syscall.SIGTERM)
		ready := os.NewFile(3, "ready")
		if _, err := ready.Write([]byte{'R'}); err != nil {
			os.Exit(3)
		}
		time.Sleep(10 * time.Second)
		runtime.KeepAlive(ready)
		os.Exit(4)
	case "launcher":
		child := exec.Command(os.Args[0], "-test.run=^TestDevCancelBuildTree$")
		child.Env = append(os.Environ(), mode+"=grandchild")
		child.ExtraFiles = []*os.File{os.NewFile(3, "ready")}
		if os.Getenv("HUM_TEST_DEV_EXIT") == "1" {
			if err := child.Start(); err != nil {
				os.Exit(7)
			}
			// Parent releases our stdin only after the grandchild is ready.
			_, _ = io.Copy(io.Discard, os.Stdin)
			os.Exit(0)
		}
		if err := child.Run(); err != nil {
			os.Exit(5)
		}
		os.Exit(6)
	}
	for _, scenario := range []string{"cancel", "leader exits first"} {
		t.Run(scenario, func(t *testing.T) {
			natural := scenario == "leader exits first"
			ready, writeEnd, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer ready.Close()
			defer writeEnd.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			cmd := exec.Command(os.Args[0], "-test.run=^TestDevCancelBuildTree$")
			cmd.Env = append(os.Environ(), mode+"=launcher")
			gate, release, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer gate.Close()
			defer release.Close()
			cmd.Stdin = gate
			if natural {
				cmd.Env = append(cmd.Env, "HUM_TEST_DEV_EXIT=1")
			}
			cmd.ExtraFiles = []*os.File{writeEnd}
			done := make(chan error, 1)
			go func() { done <- runDevBuild(ctx, cmd, newDevBuildLog()) }()
			if err := ready.SetReadDeadline(time.Now().Add(4 * time.Second)); err != nil {
				t.Fatal(err)
			}
			var b [1]byte
			if _, err := io.ReadFull(ready, b[:]); err != nil || b[0] != 'R' {
				t.Fatalf("grandchild did not start: %q, %v", b, err)
			}
			writeEnd.Close()
			if natural {
				release.Close()
			} else {
				cancel()
			}
			if err := <-done; natural && err != nil || !natural && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if _, err := ready.Read(b[:]); err != io.EOF {
				t.Fatalf("descendant still holds the readiness pipe: %v", err)
			}
		})
	}
}

func TestDevEditInterruptsBlockedCheck(t *testing.T) {
	project, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(project, "app"), 0755); err != nil {
		t.Fatal(err)
	}
	revision := devSnapshot{}
	if err := revision.scan(project); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err = watchDevCheck(ctx, project, revision, func(check context.Context, _ func() error) error {
		if err := os.WriteFile(filepath.Join(project, "app", "saved.rt"), []byte("saved"), 0600); err != nil {
			return err
		}
		<-check.Done()
		return check.Err()
	})
	if !errors.Is(err, errDevChanged) {
		t.Fatalf("blocked check did not yield to edit: %v", err)
	}
}

func TestDevSupersededCandidate(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, f := range []string{"candidate", "candidate.verdict"} {
		if err := os.WriteFile(f, []byte("checked"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := publishApp("candidate"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("candidate", []byte("overtaken"), 0755); err != nil {
		t.Fatal(err)
	}
	pin := ".dev-ABCDEF"
	err := publishCurrentApp("candidate", pin, func() error { return errDevChanged })
	if !errors.Is(err, errDevChanged) {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(".hum/bin/app", pin)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("discarded executable retained: %v", err)
	}
	data, err := os.ReadFile(".hum/bin/app/app")
	if err != nil || string(data) != "checked" {
		t.Fatalf("published stale executable: %q, %v", data, err)
	}
}

func TestDevServePinsCheckedInode(t *testing.T) {
	t.Chdir(t.TempDir())
	pin := ".dev-" + rand.Text()
	for _, path := range []string{"candidate", "candidate.verdict"} {
		if err := os.WriteFile(path, []byte("accepted"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := publishCurrentApp("candidate", pin, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("candidate", []byte("another build"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := publishApp("candidate"); err != nil {
		t.Fatal(err)
	}
	cmd := devServeCommand("hum", ".", "4317", pin)
	name, err := serveAppName(cmd.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if name, err := serveAppName("/usr/bin/hum"); err != nil || name != "app" {
		t.Fatalf("ordinary serve no longer selects the published app: %s, %v", name, err)
	}
	if _, err := serveAppName(devChildArgv0 + ".dev-ABC/../../outside"); err == nil {
		t.Fatal("accepted a path instead of a private pin name")
	}
	data, err := os.ReadFile(filepath.Join(".hum/bin/app", name))
	if err != nil || string(data) != "accepted" {
		t.Fatalf("serve selected wrong app: %q, %v", data, err)
	}
}
func TestDevSourceSnapshot(t *testing.T) {
	project, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(project)
	if err := os.MkdirAll("app/src", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("asset.css", []byte("aa"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../asset.css", "app/src/app.css"); err != nil {
		t.Fatal(err)
	}
	before := devSnapshot{}
	if err := before.scan(project); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(".hum/bin", 0700); err != nil {
		t.Fatal(err)
	}
	after := devSnapshot{}
	if err := after.scan(project); err != nil || !maps.Equal(before, after) {
		t.Fatalf("build outputs triggered reload: %v", err)
	}
	st, err := os.Stat("asset.css")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("next", []byte("bb"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes("next", st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename("next", "asset.css"); err != nil {
		t.Fatal(err)
	}
	if err := after.scan(project); err != nil || maps.Equal(before, after) {
		t.Fatalf("missed linked asset replaced with same size and mtime: %v", err)
	}
	t.Setenv("HUM_NATIVE_KEYS", filepath.Join(project, "asset.css"))
	if err := after.scan(project); err == nil {
		t.Fatal("accepted a source link to runtime credentials")
	}
	t.Setenv("HUM_NATIVE_KEYS", "")
	if err := os.Symlink(os.TempDir(), filepath.Join("app", "outside")); err != nil {
		t.Fatal(err)
	}
	if err := after.scan(project); err == nil {
		t.Fatal("accepted external source link")
	}
}

func TestDevLocalDiagnostics(t *testing.T) {
	output := newDevBuildLog()
	for _, part := range []string{"ERROR: /workspace/app/BUILD.bazel:4:14: build failed\nAuthorization: Bearer PRIVATE\nerror: this value may ", "have been moved\n  --> /workspace/app/src/main.rt:17:9\n", "  | <script>PRIVATE</script>\n"} {
		_, _ = output.Write([]byte(part))
	}
	page := &devPage{port: "4317"}
	page.set(output.detail())
	for _, tc := range []struct {
		host, origin, site string
		status             int
	}{
		{"127.0.0.1:4317", "", "none", 503}, {"localhost:4317", "http://localhost:4317", "same-origin", 503},
		{"localhost:4320", "", "", 403}, {"attacker.test:4317", "", "", 403},
		{"localhost:4317", "http://localhost:1234", "", 403}, {"localhost:4317", "", "cross-site", 403},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+"/x?token=PRIVATE", nil)
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		if tc.site != "" {
			r.Header.Set("Sec-Fetch-Site", tc.site)
		}
		w := httptest.NewRecorder()
		page.ServeHTTP(w, r)
		body := w.Body.String()
		if w.Code != tc.status || strings.Contains(body, "PRIVATE") || (tc.status == 503) != strings.Contains(body, "app/src/main.rt:17:9") {
			t.Errorf("%+v: %d %q", tc, w.Code, body)
		}
	}
}
