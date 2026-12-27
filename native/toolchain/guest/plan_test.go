package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestPlanRequiresBothProofs(t *testing.T) {
	argv := [][]string{
		{compiler, "bodies", "--crate-name", "app", "--output", appOut + "/app.rtb", "--export-output", appOut + "/app.rtg", "app/src/main.rt"},
		{compiler, "theorem", "--crate-name", "app", "--tests", "--output", appOut + "/app.tests.theorem", "app/src/main.rt"},
		{compiler, "theorem", "--crate-name", "app", "--output", appOut + "/app.theorem", "app/src/main.rt"},
		{compiler, "verdict", "--crate-name", "app", "--output", appOut + "/app.verdict", "--bodies", appOut + "/app.rtb", appOut + "/app.theorem"},
	}
	data, err := json.Marshal(argv)
	if err != nil {
		t.Fatal(err)
	}
	for _, optimize := range []bool{false, true} {
		got, err := parsePlan(data, optimize)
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
		if _, err := parsePlan([]byte(bad), false); err == nil {
			t.Fatal("accepted a plan that bypasses a required proof or the optimization marker")
		}
	}
}

func TestDiagnosticDoesNotEchoSource(t *testing.T) {
	var d diagnostic
	d.Write([]byte("error: expected secret_identifier, found secret_value\n --> app/src/secret_module.rt:"))
	d.Write([]byte("23:4\n  23 | secret_literal\n"))
	if got := d.kind + d.location; got != ": syntax or type error at application source:23:4" {
		t.Fatalf("unexpected diagnostic: %q", got)
	}
}
