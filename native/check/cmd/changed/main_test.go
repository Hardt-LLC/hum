package main

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestChangedCommand(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("GOWORK", "off")
	t.Setenv("GOPROXY", "off")
	t.Setenv("GOTOOLCHAIN", "local")
	t.Setenv("HUM_TEST_POSTGRES", "private-value")
	check := func(status int, code string, args ...string) result {
		t.Helper()
		var out, log bytes.Buffer
		got := run(append(args, "--json"), &out, &log)
		var r result
		if got != status || log.Len() != 0 || strings.Contains(out.String(), "private-value") ||
			json.Unmarshal(out.Bytes(), &r) != nil || r.Code != code || r.OK != (code == "passed") {
			t.Fatalf("%v: got status %d, report %s, log %q", args, got, &out, &log)
		}
		return r
	}
	check(2, "usage", "--json")
	check(2, "usage", "private-value")
	check(2, "git_unavailable")
	pathsGit(t, "init", "-q")
	check(0, "no_changes")
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("private-value", "")
	if r := check(0, "planned", "--plan"); r.Scope != "full" || len(r.Steps) == 0 {
		t.Fatal("unknown file did not require a full checkout run")
	}
	check(2, "full_required")
	if err := os.Remove("private-value"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll("native/check", 0700); err != nil {
		t.Fatal(err)
	}
	write("native/check/go.mod", "module example.com/local\n\ngo 1.25.0\n")
	write(".git/info/exclude", "native/check/go.mod\n")
	const file = "native/check/diagnostics_test.go"
	write(file, `package local
import ("testing"; "os")
func TestContract(t *testing.T) { os.WriteFile("ran", nil, 0600); t.Fatal("private-value") }
`)
	if r := check(0, "planned", "--plan"); r.Scope != "focused" || len(r.Steps) != 1 {
		t.Fatal("expected one focused test")
	}
	if _, err := os.Stat("native/check/ran"); !os.IsNotExist(err) {
		t.Fatal("planning ran the project test")
	}
	// The failing test must prevent later modules from running.
	if err := os.MkdirAll("native/preview", 0700); err != nil {
		t.Fatal(err)
	}
	const later = "native/preview/later_test.go"
	write(later, "package later")
	if r := check(1, "failed"); len(r.Steps) != 2 || r.Steps[0].Status != "failed" || r.Steps[1].Status != "pending" {
		t.Fatal("did not stop at first failure")
	}
	if err := os.Remove(later); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove("native/check/ran"); err != nil {
		t.Fatal("failure did not come from the selected test:", err)
	}
	write(file, `package local
import ("testing"; "os")
func TestContract(t *testing.T) { if _, ok := os.LookupEnv("HUM_TEST_POSTGRES"); ok { t.Fatal("inherited optional database") } }
`)
	check(0, "passed")
}
