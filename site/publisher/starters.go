package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// Build from the same two private trees used for the downloads. In particular,
// app/BUILD.bazel differs from the example's and a previous checkout build is
// never evidence for either starter. The launcher requires a Rattle verdict.
func bundleStarters(stage, command, bundle string) {
	stage = must(filepath.EvalSymlinks(stage))
	for _, name := range []string{"native", "native-triage"} {
		dir := filepath.Join(stage, name)
		for _, action := range []string{"audit", "build"} {
			cmd := exec.Command("./hum", action, "app")
			cmd.Dir, cmd.Stdout, cmd.Stderr = dir, os.Stderr, os.Stderr
			check(cmd.Run())
		}
		copyFile(dir, ".hum/bin/app/app", filepath.Join(bundle, name+".elf"))
	}
	// Identify the counter before deciding whether to run a project launcher.
	// Unlike the other native starters, its app target uses the optimized build.
	copyFile(filepath.Join(stage, "native"), "app/BUILD.bazel", filepath.Join(bundle, "counter.bazel"))
	save(bundle, "emu.wasm", emulator())
	for _, name := range []string{"audit.sh", "audit.awk"} {
		copyFile("host", name, filepath.Join(bundle, name))
	}
	for _, name := range []string{"starter.go", "emulator.go", "vm.go", "changes.go", "changed.go", "doctor.go"} {
		copyFile("native/portable", name, filepath.Join(command, name))
	}
	for _, ext := range []string{"mod", "sum"} {
		copyFile("native/portable", "cli."+ext, filepath.Join(command, "go."+ext))
	}
	// Only in-memory SQLite is linked. Never stage disk or maintenance APIs.
	db := filepath.Join(command, "sqlite")
	mustMkdir(db)
	for _, name := range []string{"driver_nocgo.go", "protocol.go", "preview.go", "sql.go"} {
		copyFile("deploy/sqlite", name, filepath.Join(db, name))
	}
	goRoot := runtime.GOROOT()
	// Homebrew puts the Go distribution's notices alongside libexec.
	if _, err := os.Lstat(filepath.Join(goRoot, "LICENSE")); os.IsNotExist(err) && filepath.Base(goRoot) == "libexec" {
		goRoot = filepath.Dir(goRoot)
	}
	notices := archiveFiles{
		"hum-license.txt":        {source: "LICENSE"},
		"elf-license.txt":        {source: "web/elf-license.txt"},
		"rattle-licenses.tar.gz": {content: must(os.ReadFile(regular(filepath.Join(stage, "native"), ".hum/bin/rattle-licenses.tar.gz")))},
		"go-license.txt":         {content: must(os.ReadFile(filepath.Join(goRoot, "LICENSE")))},
	}
	// Resolve only pinned Go inputs once. The four cross-builds stay offline.
	// Collect licenses from these very modules, not a separate online source.
	cmd := exec.Command("go", "list", "-mod=readonly", "-deps", "-f", `{{with .Module}}{{if not .Main}}{{.Path}}{{"\t"}}{{.Dir}}{{end}}{{end}}`, ".")
	cmd.Dir, cmd.Stderr = command, os.Stderr
	proxy := "https://proxy.golang.org"
	if os.Getenv("GOPROXY") == "off" {
		proxy = "off"
	}
	cmd.Env = append(buildEnv(), "GOPROXY="+proxy)
	for line := range strings.SplitSeq(string(must(cmd.Output())), "\n") {
		if line == "" {
			continue
		}
		module, dir, ok := strings.Cut(line, "\t")
		if !ok || dir == "" {
			fail("unknown dependency for bundled runtime")
		}
		if _, exists := notices[module+"/LICENSE"]; exists {
			continue
		}
		dir = must(filepath.EvalSymlinks(dir))
		notices[module+"/LICENSE"] = member{content: must(os.ReadFile(regular(dir, "LICENSE")))}
		if _, err := os.Lstat(filepath.Join(dir, "NOTICE")); !os.IsNotExist(err) {
			notices[module+"/NOTICE"] = member{content: must(os.ReadFile(regular(dir, "NOTICE")))}
		}
	}
	pack(filepath.Join(bundle, "notices.tar.gz"), ".", repositoryArchive, notices)
}
