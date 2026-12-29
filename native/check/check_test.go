package check

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func readReport(t *testing.T, mode, text string, status int) report {
	t.Helper()
	log := NewLog("app", mode)
	for len(text) != 0 {
		n := min(len(text), 11)
		if wrote, err := log.Write([]byte(text[:n])); err != nil || wrote != n {
			t.Fatalf("short write %d: %v", wrote, err)
		}
		text = text[n:]
	}
	var err error
	if status != 0 {
		err = errors.New("PRIVATE")
	}
	var out bytes.Buffer
	if got := log.finish(&out, err, "./hum", false); got != status {
		t.Fatalf("expected exit %d, got %d: %s", status, got, out.String())
	}
	var r report
	if strings.Contains(out.String(), "PRIVATE") || json.Unmarshal(out.Bytes(), &r) != nil || r.OK != (status == 0) || r.Findings == nil {
		t.Fatalf("unsafe or invalid report: %s", out.String())
	}
	return r
}

func TestCompilerOutput(t *testing.T) {
	log := "ERROR: /workspace/app/BUILD.bazel:3:21: PRIVATE\n" +
		"\x1b[31merror:\x1b[0m expected `u32`, found `PRIVATE`\r\n --> /PRIVATE/execroot/_main/app/src/main.rt:19:21\r\n19 | PRIVATE\n" +
		"error: this value may have been moved\n --> ./app/src/sub/module.rt:22:5\nnote: the move is at app/src/sub/module.rt:15:3\n" +
		"error: `PRIVATE` doesn't implement `hum::Bind`\n --> /workspace/lib/hum/src/bind.rt:6:7\nnote: in the macro call at app/src/custom_api.rt:3:2"
	r := readReport(t, "docker", log, 1)
	if r.Stage != "compiler" || len(r.Findings) != 3 || !slices.Equal(r.Next, []string{"./hum", "check", "app", "--json"}) {
		t.Fatal(r)
	}
	for i, expected := range []struct {
		code, file   string
		line, column int
	}{
		{"type_mismatch", "app/src/main.rt", 19, 21},
		{"ownership", "app/src/sub/module.rt", 22, 5},
		{"binding", "app/src/custom_api.rt", 3, 2},
	} {
		f := r.Findings[i]
		if f.Code != expected.code || f.File != expected.file || f.Line != expected.line || f.Column != expected.column || f.Fix == "" || f.Message == "" {
			t.Errorf("bad diagnostic: %+v", f)
		}
	}
	if result := readReport(t, "docker", log, 0); len(result.Findings) != 0 || result.Stage != "test" || len(result.Next) != 0 {
		t.Fatalf("text overrode successful build: %+v", result)
	}
}

func TestPrivatePathsAndResourceLimits(t *testing.T) {
	for _, location := range []string{"/PRIVATE/app/src/main.rt:2:1", "app/src/../PRIVATE.rt:9:1", "app/src/PRIVATE.rt:000:4", "app/src/PRIVATE.rt:1:2 unsafe", "app/src/PRIVATE.rt:22222222222:1"} {
		r := readReport(t, "local", "error: PRIVATE is not in scope\n  --> "+location, 1)
		if f := r.Findings[0]; f.File != "" || f.Line != 0 || f.Code != "name_resolution" {
			t.Fatal(f)
		}
	}
	text := "error: " + strings.Repeat("PRIVATE", 3000) + "\n --> app/src/PRIVATE.rt:12:1\n7 | error: PRIVATE\n"
	r := readReport(t, "sandbox", text+"error: this needs a type annotation\n --> app/src/main.rt:4:2", 1)
	if len(r.Findings) != 1 || r.Findings[0].Line != 4 || r.Findings[0].Code != "type_annotation" {
		t.Fatal(r)
	}
	r = readReport(t, "local", strings.Repeat("error: PRIVATE\n --> app/src/main.rt:20:2\n", 500), 1)
	if len(r.Findings) != 1 {
		t.Fatalf("repeated diagnostics: %d", len(r.Findings))
	}
	r = readReport(t, "docker", "ERROR: /workspace/app/BUILD.bazel:9:6: no such target '//PRIVATE'", 1)
	if r.Stage != "build" || r.Findings[0].File != "app/BUILD.bazel" {
		t.Fatal(r)
	}
}

func TestDistinctFailuresAndTestVerdict(t *testing.T) {
	var text strings.Builder
	for i := 1; i <= 12; i++ {
		fmt.Fprintf(&text, "error: expected PRIVATE\n --> app/src/main.rt:%d:2\n", i)
	}
	r := readReport(t, "local", text.String(), 1)
	if len(r.Findings) != 8 || !r.Truncated || r.Findings[7].Line != 8 {
		t.Fatal(r)
	}
	for label, mode := range map[string]string{"local Linux (HUM_LOCAL_RATTLE is set).": "local", "isolated Linux.": "sandbox", "Docker (default).": "docker"} {
		r = readReport(t, "none", "Build mode: "+label+"\nFAIL: //lib/hum:hum_test (PRIVATE)\n", 1)
		if r.Mode != mode || r.Stage != "test" || r.Findings[0].Code != "test_failed" {
			t.Fatal(r)
		}
	}
}

func TestNoFalseVerdict(t *testing.T) {
	for _, text := range []string{"", "18 | error: PRIVATE", "hum: PRIVATE", "{\"ok\":true}", "docker: Cannot connect to the Docker daemon at PRIVATE"} {
		r := readReport(t, "docker", text, 2)
		if len(r.Findings) != 1 || r.Findings[0].Fix == "" || len(r.Next) != 0 {
			t.Fatal(r)
		}
	}
	for _, args := range [][]string{{"--json", "--json"}, {"--json", "../PRIVATE"}, {"--vm", "--json", "--mac"}, {"app", "app", "--json"}, {"--offline", "--json"}, {"--json", "--fresh", "--fresh"}} {
		if _, ok := Parse(args); ok {
			t.Errorf("accepted %q", args)
		}
	}
}

func TestRecheckKeepsPinnedTargetAndFreshBuild(t *testing.T) {
	log := NewLog("app", "mac-native")
	fmt.Fprint(log, "Rattle compiler: bodies (exit 1): syntax error at app/src/main.rt:74:4")
	var out bytes.Buffer
	var r report
	if status := log.finish(&out, errors.New("private-path"), "hum", true); status != 1 || json.Unmarshal(out.Bytes(), &r) != nil ||
		!slices.Equal(r.Next, []string{"hum", "check", "app", "--json", "--mac-native", "--fresh"}) {
		t.Fatal(out.String())
	}
}

func TestIsolatedAuditDoesNotTrustDiagnosticText(t *testing.T) {
	r := readReport(t, "vm", "app/src/PRIVATE.rt:8 [sensitive-log] PRIVATE\n  Fix: PRIVATE\napp/src/main.rt:12 [triage-owner] PRIVATE\n", 1)
	if len(r.Findings) != 2 || r.Findings[0].File != "" || r.Findings[0].Line != 8 ||
		r.Findings[1].File != "app/src/main.rt" || !strings.Contains(r.Findings[1].Fix, "Access::Owner") ||
		r.Findings[1].Fix == r.Findings[0].Fix {
		t.Fatal(r.Findings)
	}
}

func TestIsolatedCompiler(t *testing.T) {
	for _, status := range []string{"exit status 1", "exit 1"} {
		r := readReport(t, "mac-native", "hum: Rattle compiler: test theorem ("+status+"): name resolution error at app/src/main.rt:71:9", 1)
		f := r.Findings[0]
		if r.Stage != "test_theorem" || f.Code != "name_resolution" || f.File != "app/src/main.rt" || f.Line != 71 || f.Column != 9 {
			t.Fatal(r)
		}
	}
	r := readReport(t, "vm", "hum: Rattle compiler: bodies (exit 1): syntax error at application source:24:3", 1)
	if f := r.Findings[0]; f.File != "" || f.Line != 24 || f.Column != 3 {
		t.Fatal(f)
	}
	r = readReport(t, "vm", "hum: Rattle compiler: verdict (exit 1): proof obligation failed at /PRIVATE/file:1:2", 2)
	if r.Findings[0].File != "" {
		t.Fatal(r)
	}
	r = readReport(t, "vm", "app/src/main.rt:12 [hardcoded-credential] PRIVATE\n  Fix: PRIVATE\nhum: --vm build stopped at source audit: exit status 1", 1)
	if r.Stage != "audit" || r.Findings[0].Line != 12 || r.Findings[0].Code != "hardcoded-credential" {
		t.Fatal(r)
	}
	if r = readReport(t, "mac", "Reused checked build for identical compiler inputs.\n", 0); r.Stage != "verdict" || len(r.Findings) != 0 {
		t.Fatal(r)
	}
}
