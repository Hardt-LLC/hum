package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"slices"
	"strings"
)

// The app may bear little resemblance to its starter. Select the framework
// profile by its installed components, never by executing a project command.
func upgradeProfile(t *upgradeTree) string {
	host, err := t.dir("host", false)
	if err != nil {
		return ""
	}
	for _, p := range []string{"app/src/main.rt", "app/BUILD.bazel"} {
		d, err := t.dir(path.Dir(p), false)
		if err != nil {
			return ""
		}
		if st, err := d.Lstat(path.Base(p)); err != nil || !st.Mode().IsRegular() {
			return ""
		}
	}
	has := func(name string) bool {
		_, err := host.Lstat(name)
		return !errors.Is(err, fs.ErrNotExist)
	}
	if has("new.mjs") || has("native.sh") == has("worker.mjs") {
		return ""
	}
	component := func(name string) bool {
		_, err := t.dir(name, false)
		return !errors.Is(err, fs.ErrNotExist)
	}
	if has("native.sh") {
		if has("preview.sh") || component("native/preview") {
			return "native-triage"
		}
		if has("pg-tunnel.sh") || component("deploy/sqlite") {
			return "native-api"
		}
		return "native"
	}
	if has("triage-preview.mjs") || has("triage-samples.mjs") {
		return "triage"
	}
	return "starter"
}

// Only regular files from these parts of the selected embedded archive are
// eligible. No app, build configuration, adapter pins, workflow or data paths.
func frameworkFile(name string) bool {
	if name == "hum" || name == "AGENTS.md" {
		return true
	}
	if name == "host/runtime-lock.json" || name == "host/package.json" || name == "host/package-lock.json" {
		return false
	}
	for _, prefix := range []string{"lib/", "native/", "host/", "web/", "deploy/sqlite/", "deploy/pg-tunnel/"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func (t *upgradeTree) digest(name string) string {
	dir, err := t.dir(path.Dir(name), false)
	if err == nil {
		sum, mode, e := upgradeDigest(dir, path.Base(name))
		if e == nil {
			if name == "hum" && mode&0100 == 0 {
				return "invalid"
			}
			return sum
		}
		err = e
	}
	if errors.Is(err, fs.ErrNotExist) {
		return ""
	}
	return "invalid"
}

// Match a single release, not a mix of individually valid historical files.
// If none matches, show only known framework paths from the nearest baseline.
func upgradeBaseline(actual, target map[string]string) (string, []string) {
	expected := maps.Clone(target)
	mismatches := func() []string {
		var paths []string
		for name, sum := range expected {
			if actual[name] != sum {
				paths = append(paths, name)
			}
		}
		return paths
	}
	best := mismatches()
	for _, release := range upgradeHistory {
		for name, sum := range release.before {
			if _, managed := expected[name]; managed {
				expected[name] = sum
			}
		}
		if diff := mismatches(); len(diff) == 0 {
			return release.version, nil
		} else if len(diff) < len(best) {
			best = diff
		}
	}
	slices.Sort(best)
	return "", best
}

func upgrade(args []string) error {
	report := struct {
		SchemaVersion int      `json:"schemaVersion"`
		Version       string   `json:"version"`
		Baseline      string   `json:"baseline,omitempty"`
		OK            bool     `json:"ok"`
		Code          string   `json:"code"`
		Message       string   `json:"message"`
		Files         []string `json:"files"`
		Conflicts     []string `json:"conflicts,omitempty"`
		Preserved     []string `json:"preserved,omitempty"`
	}{SchemaVersion: 1, Version: version, Files: []string{}}
	machine := slices.Contains(args, "--json")
	finish := func(status int, code, message string) error {
		report.OK = code == "current" || code == "applied"
		report.Code, report.Message = code, message
		if machine {
			if err := json.NewEncoder(os.Stdout).Encode(report); err != nil {
				return errIncomplete
			}
		} else {
			fmt.Printf("Hum %s: %s\n", version, message)
			for _, name := range report.Files {
				fmt.Println(" ", name)
			}
			for _, name := range report.Conflicts {
				fmt.Println("  Conflict:", name)
			}
			for _, name := range report.Preserved {
				fmt.Println("  Kept local:", name)
			}
		}
		return checkStatus(status)
	}
	var apply, jsonSeen bool
	for _, arg := range args {
		switch {
		case arg == "--apply" && !apply:
			apply = true
		case arg == "--json" && !jsonSeen:
			jsonSeen = true
		default:
			return finish(2, "usage", "Use hum upgrade [--apply] [--json]. Without --apply, no files change.")
		}
	}
	root, err := os.OpenRoot(".")
	if err != nil {
		return finish(2, "project_required", "Cannot open the current directory.")
	}
	defer root.Close()
	if _, err := root.Lstat(upgradeStage); !errors.Is(err, fs.ErrNotExist) {
		return finish(2, "busy", "Review .hum-upgrade before continuing. Another upgrade may be running or interrupted.")
	}
	tree := upgradeTree{dirs: map[string]*os.Root{".": root}}
	defer tree.close()
	profile := upgradeProfile(&tree)
	if profile == "" {
		return finish(2, "project_required", "Run inside a generated Hum project, not a framework checkout.")
	}
	archive, err := bundle.Open("bundle/hum-" + profile + ".tar.gz")
	if err != nil {
		return finish(2, "starter_unavailable", "The installed CLI lacks the matching framework files.")
	}
	defer archive.Close()
	actual, expected := map[string]string{}, map[string]string{}
	var changes []upgradeChange
	var buf bytes.Buffer
	err = readStarter(nil, archive, nil, func(name string, src io.Reader) error {
		if !frameworkFile(name) {
			return nil
		}
		buf.Reset()
		if _, err := buf.ReadFrom(src); err != nil {
			return err
		}
		want, got := fmt.Sprintf("%x", sha256.Sum256(buf.Bytes())), tree.digest(name)
		if name == "AGENTS.md" && got != want && !slices.ContainsFunc(upgradeHistory, func(r upgradeRelease) bool {
			return got != "" && r.before[name] == got
		}) {
			report.Preserved = append(report.Preserved, name)
			return nil
		}
		actual[name], expected[name] = got, want
		if got != want {
			change := upgradeChange{path: name, before: got}
			if apply {
				change.data = bytes.Clone(buf.Bytes())
			}
			changes = append(changes, change)
		}
		return nil
	})
	if err != nil || expected["hum"] == "" {
		return finish(2, "starter_unavailable", "Could not read the framework from the installed CLI.")
	}
	if len(changes) == 0 {
		return finish(0, "current", "Framework files already match. No app checks ran.")
	}
	report.Baseline, report.Conflicts = upgradeBaseline(actual, expected)
	if len(report.Conflicts) != 0 {
		return finish(1, "conflict", "No files changed. Review local edits, links or an unsupported version against a fresh starter. Do not discard your changes.")
	}
	for _, change := range changes {
		report.Files = append(report.Files, change.path)
	}
	slices.Sort(report.Files)
	if !apply {
		return finish(0, "planned", "Would update these files. Back up your project, then run hum upgrade --apply to proceed.")
	}
	verify := func() error {
		// Reopen parents: a directory or an otherwise unchanged runtime file
		// may have been replaced while the new files were being staged.
		fresh := upgradeTree{dirs: map[string]*os.Root{".": root}}
		defer fresh.close()
		for name, want := range expected {
			if fresh.digest(name) != want {
				return errors.New("framework changed during upgrade")
			}
		}
		return nil
	}
	if err := applyUpgrade(root, changes, verify); err != nil {
		if errors.Is(err, errUpgradeRecovery) {
			return finish(2, "recovery_required", "Stop. Review .hum-upgrade directories and saved old-* files against your backup before continuing.")
		}
		return finish(2, "apply_failed", "Upgrade stopped. Check for concurrent edits, permissions or a previous upgrade, then preview again.")
	}
	return finish(0, "applied", "Updated framework files. Review the changes and rerun your app checks before use.")
}
