package main

import (
	"io/fs"
	"path"
	"strings"
)

var changedModules = [...]string{"native/check", "native/preview", "native/packages", "native/toolchain", "native/relay", "native/cli", "native/edge", "deploy/pg-tunnel", "deploy/sqlite"}
var isolatedExamples = [...]string{"api", "catalog", "counter", "desk", "dispatch", "fieldnotes", "gateway", "jobs", "ledger", "oncall", "relay", "roster", "server"}

// Only fixed suite names and directories from these lists become arguments.
// Collect all obligations before emitting commands: a fallback for one path
// need not cover a sibling change's preview or standalone Go tests.
func plan(paths []string) (full bool, commands [][]string) {
	modules := make(map[string]bool)
	examples := make(map[string]bool)
	var native, site, preview, http, bench, audit, fresh, watch, scope, merge bool
	for _, file := range paths {
		if !fs.ValidPath(file) {
			full = true
			continue
		}
		base := path.Base(file)
		buildRule := base == "BUILD" || strings.HasSuffix(base, ".bazel") || strings.HasSuffix(base, ".bzl") || base == "go.mod" || base == "go.sum" || base == "go.work" || base == "go.work.sum"
		if buildRule {
			full = true
		}
		matched := false
		for _, module := range changedModules {
			if !strings.HasPrefix(file, module+"/") {
				continue
			}
			matched = true
			switch {
			case strings.HasPrefix(file, "native/toolchain/kit/"):
				site = true
			case buildRule:
				modules[module] = true
			case strings.HasSuffix(file, "_test.go"), path.Dir(file) == "native/check/cmd/changed" && strings.HasSuffix(file, ".go"):
				modules[module] = true
			case strings.HasSuffix(file, ".go") || (module == "deploy/sqlite" && (base == "driver.c" || base == "driver.h")):
				switch module {
				case "native/check", "native/packages", "native/preview":
					native = true
					modules["native/cli"] = true
				case "native/toolchain", "native/relay":
					native = true
				case "deploy/sqlite":
					modules[module] = true
					modules["native/cli"] = true
					native = true
				case "native/cli":
					modules[module] = true
					if strings.HasPrefix(file, "native/cli/keys/") || strings.HasPrefix(file, "native/cli/exclusive/") {
						modules["native/edge"] = true
					}
					if file == "native/cli/new.go" || file == "native/cli/files.go" || file == "native/cli/report.go" {
						site = true
					}
				default:
					modules[module] = true
				}
			default:
				full = true
				modules[module] = true
			}
			break
		}
		if matched {
			continue
		}
		if buildRule {
			if strings.HasPrefix(file, "examples/triage/") {
				preview = true
			}
			continue
		}
		switch {
		case file == "native/portable/cli.mod", file == "native/portable/cli.sum":
			full = true
		case file == "site/src/book/http.md":
			site = true
			http = true
		case strings.HasPrefix(file, "examples/triage/"):
			preview = true
		case strings.HasPrefix(file, "examples/native/"):
			http = true
		case strings.HasPrefix(file, "examples/"):
			name, leaf, ok := strings.Cut(strings.TrimPrefix(file, "examples/"), "/")
			for _, allowed := range isolatedExamples {
				if ok && allowed == name && (strings.HasPrefix(leaf, "src/") || leaf == "app.css" || leaf == "app.js") {
					examples[allowed] = true
					matched = true
					break
				}
			}
			if !matched {
				full = true
			}
		case strings.HasPrefix(file, "site/"), strings.HasPrefix(file, "native/portable/"):
			site = true
		case strings.HasPrefix(file, "bench/http/client/") && strings.HasSuffix(file, ".go"):
			bench = true
		default:
			switch file {
			case "README.md", "AGENTS.md", "CONTRIBUTING.md", "host/starters.json", "host/new-native.sh", "host/new.mjs", "native/package.sh",
				"tests/site-downloads.test.mjs", "tests/site.test.mjs", "tests/export.test.mjs", "tests/first-run.sh":
				site = true
			case "tests/native-control.py", "bench/reliability/native.py":
				http = true
			case "host/triage-preview.mjs", "host/triage-samples.mjs":
				preview = true
			case "tests/native-tools.sh", "tests/standalone.sh":
				native = true
			case "host/audit.awk", "host/audit.sh", "tests/audit.test.mjs":
				audit = true
			case "tests/new.test.mjs":
				fresh = true
			case "host/watch.mjs", "tests/watch.test.mjs":
				watch = true
				fresh = fresh || file == "host/watch.mjs"
			case ".github/check-scope.sh", ".github/check-scope.test.sh":
				scope = true
			case ".github/verified-merge.sh", ".github/verified-merge.test.sh":
				merge = true
			case "bench/batch/driver.mjs", "bench/batch/driver.test.mjs", "bench/service/client.mjs", "bench/service/client.test.mjs",
				"bench/service/diagnose.mjs", "bench/service/diagnose.test.mjs", "bench/service/regression.mjs", "bench/service/regression.test.mjs", "bench/service/rows.mjs":
				bench = true
			default:
				full = true
			}
		}
	}
	add := func(argv ...string) { commands = append(commands, argv) }
	if full || native {
		add("./hum", "test", "native")
	}
	if full {
		add("./hum", "test", "hosted")
		add("bash", "site/build.sh")
		add("npm", "run", "test:browser")
		add("npm", "run", "test:site")
		add("npm", "run", "test:export")
	} else if site {
		add("./hum", "test", "site")
	}
	for _, module := range changedModules {
		if !modules[module] {
			continue
		}
		switch module {
		case "native/check", "native/preview", "native/packages", "native/toolchain", "native/relay":
			if full || native {
				continue
			}
		}
		add("go", "-C", module, "test", "-mod=readonly", "-count=1", "./...")
	}
	if preview {
		add("./hum", "preview", "--check")
	}
	if http {
		add("./hum", "test", "http")
	}
	if bench {
		add("./hum", "test", "bench")
	}
	if audit && !full {
		add("node", "--test", "tests/audit.test.mjs")
	}
	if watch && !full {
		add("node", "--test", "tests/watch.test.mjs")
	}
	if fresh && !full {
		add("node", "--test", "tests/new.test.mjs")
	}
	if scope {
		add("bash", ".github/check-scope.test.sh")
	}
	if merge {
		add("bash", ".github/verified-merge.test.sh")
	}
	for _, name := range isolatedExamples {
		if examples[name] {
			pkg := "examples/" + name
			add("./hum", "audit", pkg)
			if !full {
				add("./hum", "check", pkg)
			}
		}
	}
	return full, commands
}
