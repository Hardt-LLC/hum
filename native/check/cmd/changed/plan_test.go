package main

import (
	"slices"
	"strings"
	"testing"
)

func TestPlanFocused(t *testing.T) {
	for _, module := range []string{"native/check", "native/preview", "native/packages", "native/toolchain", "native/cli", "native/edge", "deploy/pg-tunnel", "deploy/sqlite"} {
		t.Run(module, func(t *testing.T) {
			assertPlan(t, []string{module + "/sub/name_test.go"}, false, "go -C "+module+" test -mod=readonly -count=1 ./...")
		})
	}
	assertPlan(t, nil, false)
	assertPlan(t, []string{"native/toolchain/pkg_test.go", "native/relay/relay.go", "native/relay/relay.go"}, false, "./hum test native")
	assertPlan(t, []string{"native/preview/access.go", "native/check/parser_test.go"}, false, "./hum test native", "go -C native/cli test -mod=readonly -count=1 ./...")
	assertPlan(t, []string{"examples/triage/preview.json", "examples/triage/src/pages.rt", "examples/native/src/main.rt", "examples/desk/src/main.rt"}, false, "./hum preview --check", "./hum test http", "./hum audit examples/desk", "./hum check examples/desk")
	assertPlan(t, []string{"native/portable/starter.go", "native/toolchain/kit/mac.py", "site/src/book/index.md"}, false, "./hum test site")
	assertPlan(t, []string{"bench/http/client/main.go", "bench/service/client.test.mjs", "tests/audit.test.mjs", ".github/check-scope.sh"}, false, "./hum test bench", "node --test tests/audit.test.mjs", "bash .github/check-scope.test.sh")
}

func TestWatchChecks(t *testing.T) {
	const watch = "node --test tests/watch.test.mjs"
	assertPlan(t, []string{"tests/watch.test.mjs"}, false, watch)
	assertPlan(t, []string{"host/watch.mjs"}, false, watch, "node --test tests/new.test.mjs")
	assertPlan(t, []string{"host/watch.mjs", "tests/watch.test.mjs", "tests/new.test.mjs"}, false, watch, "node --test tests/new.test.mjs")
	assertPlan(t, []string{"native/check/cmd/changed/plan.go", "tests/watch.test.mjs"}, false, watch, "go -C native/check test -mod=readonly -count=1 ./...")
}

func TestPlanConservativeFallback(t *testing.T) {
	fullSuite := []string{"./hum test native", "./hum test hosted", "bash site/build.sh", "npm run test:browser", "npm run test:site", "npm run test:export"}
	for _, path := range []string{"hum", "native/check/go.mod", "examples/desk/BUILD.bazel", "examples/triage-new/src/main.rt", "examples/desk;touch bad/src/main.rt", "examples/--help/src/main.rt", "examples/desk\n/src/main.rt", "examples/desk/../../shared/source.rt", ".github/workflows/pages.yml", "tests/native.test.mjs"} {
		t.Run(path, func(t *testing.T) { assertPlan(t, []string{path}, true, fullSuite...) })
	}
	assertPlan(t, []string{"host/watch.mjs", "tests/watch.test.mjs", "hum"}, true, fullSuite...)
	paths := []string{"examples/triage/app/preview.json", "deploy/pg-tunnel/main_test.go", "hum", "native/preview/preview_test.go"}
	want := append(slices.Clone(fullSuite), "./hum preview --check", "go -C deploy/pg-tunnel test -mod=readonly -count=1 ./...")
	assertPlan(t, paths, true, want...)
	_, forward := plan(paths)
	slices.Reverse(paths)
	_, backward := plan(paths)
	if !slices.EqualFunc(forward, backward, slices.Equal[[]string]) {
		t.Fatalf("plan depends on order: %q vs %q", forward, backward)
	}
	if !slices.EqualFunc(forward[:len(fullSuite)], fullSuite, func(argv []string, cmd string) bool { return slices.Equal(argv, strings.Fields(cmd)) }) {
		t.Fatalf("full checkout steps out of order: %q", forward)
	}
}

func assertPlan(t *testing.T, paths []string, wantFull bool, want ...string) {
	t.Helper()
	full, commands := plan(paths)
	if full != wantFull || len(commands) != len(want) {
		t.Fatalf("plan(%q) = %v, %q; want %v, %q", paths, full, commands, wantFull, want)
	}
	for _, cmd := range want {
		if !slices.ContainsFunc(commands, func(argv []string) bool { return slices.Equal(argv, strings.Fields(cmd)) }) {
			t.Fatalf("plan(%q) missing %q: %q", paths, cmd, commands)
		}
	}
	for i, argv := range commands {
		if len(argv) == 3 && argv[1] == "audit" && (i+1 == len(commands) || !slices.Equal(commands[i+1], []string{"./hum", "check", argv[2]})) {
			t.Fatalf("audit must precede its check: %q", commands)
		}
	}
}
