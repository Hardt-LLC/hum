package proof

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestPlanRequiresBothProofs(t *testing.T) {
	argv := [][]string{
		{Compiler, "bodies", "--crate-name", "app", "--output", AppOut + "/app.rtb", "--export-output", AppOut + "/app.rtg", "app/src/main.rt"},
		{Compiler, "theorem", "--crate-name", "app", "--tests", "--output", AppOut + "/app.tests.theorem", "app/src/main.rt"},
		{Compiler, "theorem", "--crate-name", "app", "--output", AppOut + "/app.theorem", "app/src/main.rt"},
		{Compiler, "verdict", "--crate-name", "app", "--output", AppOut + "/app.verdict", "--bodies", AppOut + "/app.rtb", AppOut + "/app.theorem"},
	}
	data, err := json.Marshal(argv)
	if err != nil {
		t.Fatal(err)
	}
	for _, optimize := range []bool{false, true} {
		got, err := Parse(data, optimize)
		if err != nil {
			t.Fatal(err)
		}
		for i := range argv {
			want := argv[i]
			if optimize && i == 3 {
				want = slices.Insert(slices.Clone(want), 2, "-O3")
			}
			if !slices.Equal(got[i], want) {
				t.Fatalf("changed argv for stage %d (optimize=%t)", i, optimize)
			}
		}
	}
	for _, bad := range []string{
		strings.Replace(string(data), `"--tests",`, "", 1),
		strings.Replace(string(data), `"--tests"`, `"--unproved"`, 1),
		strings.Replace(string(data), `"theorem"`, `"verdict"`, 1),
		strings.Replace(string(data), `"verdict"`, `"verdict","-O3"`, 1),
		strings.Replace(string(data), `app/app.theorem"]]`, `app/previous.theorem"]]`, 1),
	} {
		if _, err := Parse([]byte(bad), false); err == nil {
			t.Fatal("accepted a plan that bypasses a required proof or the optimization marker")
		}
	}
}

func TestDiagnosticKeepsOneCauseAndLocation(t *testing.T) {
	var d Diagnostic
	d.Write([]byte("warning: unused value\n --> app/src/main.rt:2:2\nerror: expected `u32`, found `Private`\n --> app/src/pages.rt:31:6\nerror: moved\n --> app/src/main.rt:22:7"))
	if got := d.Summary(); got != ": type mismatch at app/src/pages.rt:31:6" {
		t.Fatalf("mixed diagnoses: %q", got)
	}
}

func TestDiagnosticDoesNotEchoSource(t *testing.T) {
	var d Diagnostic
	d.Write([]byte("error: expected secret_identifier, found secret_value\n --> app/src/secret_module.rt:"))
	d.Write([]byte("23:4\n  23 | secret_literal\n"))
	if got := d.Summary(); got != ": syntax or type error at application source:23:4" {
		t.Fatalf("unexpected diagnostic: %q", got)
	}
}
