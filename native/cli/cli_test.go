package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type member struct {
	name  string
	kind  byte
	value string
}

func tempPath(t *testing.T) string {
	t.Helper()
	name, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return name
}

func archive(t *testing.T, entries ...member) []byte {
	t.Helper()
	var out bytes.Buffer
	z := gzip.NewWriter(&out)
	w := tar.NewWriter(z)
	for _, e := range entries {
		h := tar.Header{Name: e.name, Typeflag: e.kind, Mode: 0644}
		if e.kind == tar.TypeReg {
			h.Size = int64(len(e.value))
		} else {
			h.Linkname = e.value
		}
		if err := w.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if e.kind == tar.TypeReg {
			if _, err := io.WriteString(w, e.value); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestRefuseUnsafeArchives(t *testing.T) {
	for _, e := range []member{
		{"../spill", tar.TypeReg, "data"}, {"/outside", tar.TypeReg, "data"}, {"a/../b", tar.TypeReg, "data"},
		{"app/src/app.css", tar.TypeSymlink, "../../spill"}, {"app/alias", tar.TypeSymlink, "app.css"},
		{"app/alias", tar.TypeLink, "app/app.css"}, {"fifo", tar.TypeFifo, ""},
		{"app/app.css", tar.TypeReg, "replacement"}, {"app/src/app.js", tar.TypeSymlink, "../app.js"},
		{"app/src/app.css/child", tar.TypeReg, "collision"},
	} {
		t.Run(e.name, func(t *testing.T) {
			base := tempPath(t)
			dest := filepath.Join(base, "project")
			entries := []member{{"./app/app.css", tar.TypeReg, "css"}}
			if strings.HasSuffix(e.name, "/child") {
				entries = append(entries, member{"app/src/app.css", tar.TypeSymlink, "../app.css"})
			}
			data := archive(t, append(entries, e)...)
			if err := createProject(dest, false, bytes.NewReader(data), io.Discard); err == nil {
				t.Fatal("accepted unsafe archive")
			}
			if _, err := os.Lstat(dest); !os.IsNotExist(err) {
				t.Fatalf("partial project: %v", err)
			}
			if _, err := os.Lstat(filepath.Join(base, "spill")); !os.IsNotExist(err) {
				t.Fatalf("wrote outside project: %v", err)
			}
		})
	}
}

func TestStarterPublication(t *testing.T) {
	p := filepath.Join(tempPath(t), "project")
	data := archive(t, member{"./", tar.TypeDir, ""}, member{"./app/src/app.css", tar.TypeSymlink, "../app.css"}, member{"./app/app.css", tar.TypeReg, "style"})
	var preview bytes.Buffer
	if err := createProject(p, true, bytes.NewReader(data), &preview); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(preview.String(), "app/app.css") {
		t.Fatal("empty preview")
	}
	if _, err := os.Lstat(p); !os.IsNotExist(err) {
		t.Fatalf("dry run created project: %v", err)
	}
	if err := createProject(p, false, bytes.NewReader(data), io.Discard); err != nil {
		t.Fatal(err)
	}
	if link, err := os.Readlink(filepath.Join(p, "app/src/app.css")); err != nil || link != "../app.css" {
		t.Fatalf("embedded link: %q, %v", link, err)
	}
	if err := createProject(p, false, bytes.NewReader(data), io.Discard); err == nil {
		t.Fatal("reused project")
	}
	if got, err := os.ReadFile(filepath.Join(p, "app/src/app.css")); err != nil || string(got) != "style" {
		t.Fatalf("overwrote existing project: %q, %v", got, err)
	}
	alias := p + "-alias"
	if err := os.Symlink(p, alias); err != nil {
		t.Fatal(err)
	}
	if err := createProject(filepath.Join(alias, "new"), false, bytes.NewReader(data), io.Discard); err == nil {
		t.Fatal("followed symlink parent")
	}
	data[len(data)-1] ^= 255
	if err := createProject(p+"-corrupt", false, bytes.NewReader(data), io.Discard); err == nil {
		t.Fatal("accepted corrupted gzip trailer")
	}
}

func TestBuildPublication(t *testing.T) {
	dir := tempPath(t)
	t.Chdir(dir)
	source := filepath.Join(dir, "candidate")
	if err := os.WriteFile(source, []byte("first"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source+".verdict", []byte("checked"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := publishApp(source); err != nil {
		t.Fatal(err)
	}
	const installed = ".hum/bin/app/app"
	old, err := os.Open(installed)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := os.WriteFile(source, []byte("second"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(source+".verdict", 0); err != nil {
		t.Fatal(err)
	}
	if err := publishApp(source); err == nil {
		t.Fatal("published without verdict")
	}
	if b, err := os.ReadFile(installed); err != nil || string(b) != "first" {
		t.Fatalf("lost last checked app: %q %v", b, err)
	}
	if err := os.WriteFile(source+".verdict", []byte("checked"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := publishApp(source); err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(old); err != nil || string(b) != "first" {
		t.Fatalf("rewrote live inode: %q %v", b, err)
	}
	if b, err := os.ReadFile(installed); err != nil || string(b) != "second" {
		t.Fatalf("new build: %q %v", b, err)
	}
}

func TestIncompatibleSettings(t *testing.T) {
	for _, env := range [][]string{
		{"HUM_NATIVE_SESSION_TTL=3600"}, {"HUM_NATIVE_LOGIN=1"}, {"HUM_NATIVE_RATE_LIMIT=5"},
		{"HUM_NATIVE_PG_PORT=05432"}, {"HUM_NATIVE_WORKERS=0"}, {"HUM_NATIVE_PG_POOL=1"},
		{"HUM_NATIVE_PG_PORT=5432", "HUM_NATIVE_PG_POOL=2"},
		{"HUM_NATIVE_PG_PORT=5432", "HUM_NATIVE_WORKERS=2", "HUM_NATIVE_PG_POOL=2", "HUM_NATIVE_PG_READERS=2"},
		{"HUM_NATIVE_PG_PORT=5432", "HUM_NATIVE_PG_BURST=1"}, {"HUM_NATIVE_TIMING=1"},
		{"HUM_NATIVE_PG_PORT=5432", "HUM_NATIVE_SQLITE=/data"}, {"HUM_NATIVE_STORE=/data"},
		{"HUM_KEYS=private"}, {"HUM_DATABASE="}, {"HUM_NATIVE_KEYS="}, {"HUM_NATIVE_KEY=/secret"},
	} {
		if _, err := parseRuntime(env); err == nil {
			t.Errorf("accepted %v", env)
		}
	}
}

func TestDatabaseInvocation(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	keys := filepath.Join(filepath.Dir(dir), filepath.Base(dir)+".keys")
	t.Cleanup(func() { os.Remove(keys) })
	if err := os.WriteFile(keys, []byte("key fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := parseRuntime([]string{"HUM_NATIVE_SQLITE=" + dir, "HUM_NATIVE_KEYS=" + keys, "HUM_NATIVE_WORKERS=2", "HUM_NATIVE_SESSION_TTL=60", "HUM_NATIVE_LOGIN=1", "HUM_NATIVE_RATE_LIMIT=50"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		cmd  string
		arg  string
		db   string
		args []string
	}{
		{"serve", "4318", dir, []string{"--hum-local", "4318", "2", "--keys-file", keys, "--sessions", "60", "--login", "--rate-limit", "50"}},
		{"migrate", "check", dir, []string{"--hum-migrate", "check"}},
		{"migrate", "manifest", "", []string{"--hum-migrate", "manifest"}},
	} {
		db, args, err := s.invocation(tc.cmd, tc.arg)
		if err != nil || db != tc.db || !slices.Equal(args, tc.args) {
			t.Errorf("%s %s => %s %v, %v", tc.cmd, tc.arg, db, args, err)
		}
	}
	pg, err := parseRuntime([]string{"HUM_NATIVE_PG_PORT=5432", "HUM_NATIVE_PG_POOL=4", "HUM_NATIVE_WORKERS=4", "HUM_NATIVE_PG_READERS=3", "HUM_NATIVE_PG_BURST=1", "HUM_NATIVE_TIMING=1"})
	if err != nil {
		t.Fatal(err)
	}
	_, args, err := pg.invocation("serve", "4317")
	if err != nil || !slices.Equal(args, []string{"--hum-local", "4317", "4", "--timing", "--postgres-tcp", "127.0.0.1:5432", "4", "--readers", "3", "--burst", "1"}) {
		t.Fatalf("PostgreSQL: %v, %v", args, err)
	}
}
