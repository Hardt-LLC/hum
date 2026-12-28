package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDeploymentArchive(t *testing.T) {
	root := tempPath(t)
	t.Chdir(root)
	rattle := filepath.Join(root, "compiler", "rattle")
	if err := os.MkdirAll(filepath.Join(rattle, "build/notices/runtime"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"app": "checked artifact", "LICENSE": "project terms", "compiler/LICENSE": "compiler terms",
		"compiler/NOTICE": "attribution", "compiler/rattle/build/notices/README.md": "notice index",
		"compiler/rattle/build/notices/runtime/LICENSE": "runtime terms", "keys": "secret", "app.sqlite": "state",
	} {
		if err := os.WriteFile(name, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	pack := func(dest string) error {
		app, err := os.Open("app")
		if err != nil {
			t.Fatal(err)
		}
		defer app.Close()
		return newArchive(dest, func(w io.Writer) error { return deploymentTar(w, rattle, app) })
	}
	if err := pack("dist.tar.gz"); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"app": "checked artifact", "LICENSE": "project terms", "licenses/rattle/LICENSE": "compiler terms", "licenses/rattle/NOTICE": "attribution", "licenses/rattle/notices/README.md": "notice index", "licenses/rattle/notices/runtime/LICENSE": "runtime terms"}
	f, err := os.Open("dist.tar.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	tr := tar.NewReader(z)
	var manifest string
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		if h.Name == "SHA256SUMS" {
			manifest = string(data)
			continue
		}
		if text, ok := want[h.Name]; !ok || text != string(data) || h.Typeflag != tar.TypeReg || (h.Name == "app") != (h.Mode&0111 != 0) {
			t.Fatalf("unexpected payload: %s", h.Name)
		}
		delete(want, h.Name)
	}
	if len(want) != 0 || !strings.Contains(manifest, fmt.Sprintf("%x  app\n", sha256.Sum256([]byte("checked artifact")))) || !strings.Contains(manifest, fmt.Sprintf("%x  licenses/rattle/notices/runtime/LICENSE\n", sha256.Sum256([]byte("runtime terms")))) {
		t.Fatalf("incomplete deployment: missing %v, manifest %q", want, manifest)
	}
	if err := pack("keys"); err == nil {
		t.Fatal("replaced an existing file")
	}
	if b, err := os.ReadFile("keys"); err != nil || string(b) != "secret" {
		t.Fatalf("existing data changed: %q, %v", b, err)
	}
	if err := os.Symlink("compiler", "link"); err != nil {
		t.Fatal(err)
	}
	if err := pack("link/out.tar.gz"); err == nil {
		t.Fatal("followed a destination directory link")
	}
	if err := os.Remove("LICENSE"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("keys", "LICENSE"); err != nil {
		t.Fatal(err)
	}
	if err := pack("bad.tar.gz"); err == nil {
		t.Fatal("packaged a linked secret as a license")
	}
	if _, err := os.Lstat("bad.tar.gz"); !os.IsNotExist(err) {
		t.Fatalf("left a partial archive: %v", err)
	}
}

func TestCompetingArchivePublisherKeepsItsFile(t *testing.T) {
	t.Chdir(tempPath(t))
	err := newArchive("app.tar.gz", func(out io.Writer) error {
		if _, err := io.WriteString(out, "ours"); err != nil {
			return err
		}
		return os.WriteFile("app.tar.gz", []byte("theirs"), 0600)
	})
	if !os.IsExist(err) {
		t.Fatalf("expected competing publication to win: %v", err)
	}
	if got, err := os.ReadFile("app.tar.gz"); err != nil || string(got) != "theirs" {
		t.Fatalf("overwrote competing archive: %q, %v", got, err)
	}
}

func TestProjectScriptsFailClosedAndInOrder(t *testing.T) {
	t.Chdir(tempPath(t))
	if err := os.Mkdir("tests", 0700); err != nil {
		t.Fatal(err)
	}
	t.Run("no scripts need no Bash", func(t *testing.T) {
		t.Setenv("PATH", "/nonexistent")
		if err := runProjectScripts("unused"); err != nil {
			t.Fatal(err)
		}
	})
	if err := os.WriteFile("tests/a.test.sh", []byte("[[ $HUM_TEST_APP == '/checked candidate' && $0 == tests/a.test.sh ]] || exit 2\nexit 23\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("tests/b.test.sh", []byte("echo ran > unexpected"), 0600); err != nil {
		t.Fatal(err)
	}
	err := runProjectScripts("/checked candidate")
	var child *exec.ExitError
	if !errors.As(err, &child) || child.ExitCode() != 23 {
		t.Fatalf("lost script status or context: %v", err)
	}
	if _, err := os.Stat("unexpected"); !os.IsNotExist(err) {
		t.Fatal("continued past failing script")
	}
	if err := os.Remove("tests/a.test.sh"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("b.test.sh", "tests/a.test.sh"); err != nil {
		t.Fatal(err)
	}
	if err := runProjectScripts("unused"); err == nil {
		t.Fatal("executed or skipped a linked test script")
	}
	if err := os.Rename("tests", "original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("missing-directory", "tests"); err != nil {
		t.Fatal(err)
	}
	if err := runProjectScripts("unused"); err == nil {
		t.Fatal("treated a dangling tests directory as an empty suite")
	}
}

func TestDoctorReportsIndependentFailuresWithoutSecrets(t *testing.T) {
	t.Chdir(tempPath(t))
	const secret = "private-value-not-for-diagnostics"
	t.Setenv("HUM_LOCAL_RATTLE", "/"+secret)
	t.Setenv("PATH", "/"+secret)
	t.Setenv("HUM_NATIVE_KEYS", "/"+secret)
	var report bytes.Buffer
	err := doctor(&report, false)
	if err == nil {
		t.Fatal("reported missing project and tools as healthy")
	}
	text := report.String() + err.Error()
	if !strings.Contains(text, "runs as your account") || !strings.Contains(text, "without secrets") || !strings.Contains(text, "./hum") {
		t.Fatalf("missing local execution boundary or project launcher guidance: %q", text)
	}
	if strings.Contains(text, secret) || !strings.Contains(text, "HUM_LOCAL_RATTLE") || !strings.Contains(text, "Bazel") || !strings.Contains(text, "project") {
		t.Fatalf("unsafe or unactionable report: %q", text)
	}
	report.Reset()
	err = doctor(&report, true)
	var result struct {
		OK                  bool
		Mode, Code, Message string
		Next                []string
	}
	if !errors.Is(err, errDiagnosis) || json.Unmarshal(report.Bytes(), &result) != nil ||
		result.OK || result.Mode != "local" || result.Code != "project_inputs" ||
		result.Message == "" || len(result.Next) != 0 || strings.Contains(report.String(), secret) {
		t.Fatalf("unsafe or misleading preflight: %v %s", err, report.String())
	}
}
