package packages

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	current   = "0.1.0-alpha.11"
	old       = "0.1.0-alpha.10"
	records   = "hum_records"
	locked    = "hum-packages.lock"
	installed = "hum_packages/notices"
)

type project struct {
	*testing.T
	catalog string
	out     bytes.Buffer
}

func fixture(t *testing.T) *project {
	t.Helper()
	lib, err := filepath.Abs("../../lib")
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	p := &project{T: t, catalog: lib}
	p.put("snapshot/src/lib.rt", "mod text;\n")
	p.put("snapshot/src/text/note.rt", "original")
	p.put("snapshot/BUILD.bazel", "untrusted")
	return p
}
func (p *project) put(path, data string) {
	p.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		p.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0644); err != nil {
		p.Fatal(err)
	}
}
func (p *project) get(path string) string {
	p.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		p.Fatal(err)
	}
	return string(b)
}
func (p *project) ok(args ...string) string {
	p.Helper()
	p.out.Reset()
	if err := run(args, &p.out); err != nil {
		p.Fatalf("%v: %v", args, err)
	}
	return p.out.String()
}
func (p *project) bad(args ...string) string {
	p.Helper()
	p.out.Reset()
	if err := run(args, &p.out); err == nil {
		p.Fatalf("unexpected success: %v", args)
	}
	return p.out.String()
}
func (p *project) rm(path string) {
	p.Helper()
	if err := os.RemoveAll(path); err != nil {
		p.Fatal(err)
	}
}
func (p *project) absent(path string) {
	p.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		p.Fatalf("expected absent %s: %v", path, err)
	}
}
func (p *project) link(old, new string) {
	p.Helper()
	if err := os.Symlink(old, new); err != nil {
		p.Fatal(err)
	}
}
func (p *project) local() { p.Helper(); p.ok("install", "notices", "local", "snapshot") }
func (p *project) copyCatalog() {
	p.Helper()
	for _, dir := range []string{"hum_csv", "hum_pagination", "hum_selection", "hum_keyset", records, records + "/releases/alpha_10"} {
		name := filepath.Join(dir, "src/lib.rt")
		p.put(filepath.Join("lib", name), p.get(filepath.Join(p.catalog, name)))
	}
}

func TestCatalogOffline(t *testing.T) {
	p := fixture(t)
	p.copyCatalog()
	search := p.ok("search", "CURSOR")
	if !strings.Contains(search, "hum_keyset") || !strings.Contains(search, "hum_pagination") || strings.Contains(search, records) {
		t.Fatal(search)
	}
	if v := p.ok("versions", records); v != current+"\n"+old+"\n" {
		t.Fatal(v)
	}
	for _, name := range []string{"hum_csv", "hum_keyset", "hum_selection", "hum_pagination"} {
		p.ok("install", name, "0.1.0")
	}
	p.ok("install", records, old)
	module := "hum_packages/" + records + "/src/lib.rt"
	check := func(want string) {
		t.Helper()
		if got := fmt.Sprintf("%x", sha256.Sum256([]byte(p.get(module)))); got != want {
			t.Fatalf("hash %s, want %s", got, want)
		}
	}
	check("f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db")
	before := p.get(locked)
	p.bad("install", records, current)
	p.bad("update", records, "latest")
	if p.get(locked) != before {
		t.Fatal("failed request replaced lock")
	}
	p.rm("hum_packages")
	p.ok("restore")
	p.ok("verify")
	if p.get(locked) != before {
		t.Fatal("restore rewrote lock")
	}
	p.ok("update", records, current)
	check("feb0a6b51166ce4adef36e06e2d0f344d07403b645736fc7a0427c069049c9d9")
	p.rm("hum_packages")
	p.ok("restore")
	check("feb0a6b51166ce4adef36e06e2d0f344d07403b645736fc7a0427c069049c9d9")
}

func TestLocalStagingAndVerification(t *testing.T) {
	p := fixture(t)
	p.local()
	pin := p.get(locked)
	build := p.get(installed + "/BUILD.bazel")
	if !strings.Contains(build, "rattle_library") || build == p.get("snapshot/BUILD.bazel") {
		t.Fatal(build)
	}
	for _, f := range []string{"BUILD.bazel", "src/lib.rt", "BUILD", "src/extra.rt"} {
		dest := installed + "/" + f
		oldData, err := os.ReadFile(dest)
		p.put(dest, "changed")
		p.bad("restore")
		p.bad("verify")
		p.bad("install", "second", "local", "snapshot")
		if p.get(dest) != "changed" || p.get(locked) != pin {
			t.Fatal("overwrote edits")
		}
		if err == nil {
			p.put(dest, string(oldData))
		} else {
			p.rm(dest)
		}
	}
	p.put("second/src/lib.rt", "module")
	p.ok("add", "second", "local", "second")
	pin = p.get(locked)
	p.rm("hum_packages")
	p.put("second/src/lib.rt", "drift")
	p.bad("restore")
	p.absent("hum_packages")
	if p.get(locked) != pin {
		t.Fatal("partial restore changed lock")
	}
	p.put("second/src/lib.rt", "module")
	p.ok("restore")
	if p.get(installed+"/src/text/note.rt") != "original" || p.get(installed+"/BUILD.bazel") != build {
		t.Fatal("wrong restored bytes")
	}
	p.rm("snapshot")
	p.rm("second")
	p.ok("verify")
	p.ok("restore")
}

func TestUnhealthyStatusIsOffline(t *testing.T) {
	p := fixture(t)
	p.copyCatalog()
	p.local()
	p.ok("install", records, old)
	p.ok("install", "hum_csv", "0.1.0")
	pin := p.get(locked)
	p.rm("snapshot")
	p.rm(installed)
	p.put("hum_packages/hum_records/src/lib.rt", "edited")
	p.put("hum_packages/stray", "untouched")
	var s struct {
		OK      bool
		Entries []struct {
			Name, State, Detail, Advice string
			Source                      map[string]string
		}
	}
	if err := json.Unmarshal([]byte(p.bad("status", "--json")), &s); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"notices": "missing", records: "altered", "hum_csv": "verified", "stray": "untracked"}
	if s.OK || len(s.Entries) != len(want) {
		t.Fatal(s)
	}
	for _, e := range s.Entries {
		if want[e.Name] != e.State || e.State != "verified" && e.Advice == "" || e.State != "untracked" && e.Source == nil {
			t.Fatal(e)
		}
		delete(want, e.Name)
	}
	p.absent(installed)
	if p.get(locked) != pin {
		t.Fatal("status touched lock")
	}
	p.put(".hum-package-write/active", "keep")
	p.bad("restore")
	p.bad("install", "other", "local", "second")
	if !strings.Contains(p.bad("status", "--json"), `"busy"`) || p.get(".hum-package-write/active") != "keep" {
		t.Fatal("competing writer touched staging")
	}
}

func TestUpdateSafelyRetiresOnlySelectedCatalogPin(t *testing.T) {
	p := fixture(t)
	p.copyCatalog()
	p.local()
	p.ok("install", records, old)
	pin := p.get(locked)
	p.rm("snapshot")
	p.rm(installed)
	source := "lib/" + records + "/src/lib.rt"
	good := p.get(source)
	p.put(source, "changed reviewed file")
	p.bad("update", records, current)
	if p.get(locked) != pin {
		t.Fatal("altered catalog published")
	}
	p.put(source, good)
	dir := "hum_packages/" + records + "/src"
	if os.Geteuid() != 0 {
		if err := os.Chmod(dir, 0500); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(dir, 0700)
		p.bad("update", records, current)
		if p.get(locked) != pin {
			t.Fatal("unremovable retirement changed lock")
		}
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	p.ok("update", records, current)
	p.absent(installed)
	p.rm("hum_packages")
	p.ok("update", records, old)
	p.absent(installed)
	pin = p.get(locked)
	p.put(locked, strings.Replace(pin, old, current, 1))
	p.bad("verify")
	p.rm("hum_packages")
	p.bad("restore")
	p.absent("hum_packages")
}

func TestRefuseLinksMalformedLocksAndUnsafeSources(t *testing.T) {
	p := fixture(t)
	for _, path := range []string{"../snapshot", "/tmp", "snapshot/../snapshot", `snapshot\\src`, "hum_packages/notices", "NUL.dir"} {
		p.bad("install", "notices", "local", path)
	}
	for _, name := range []string{"core", "std", "hum", "../outside", "con", "N"} {
		p.bad("install", name, "local", "snapshot")
	}
	for _, args := range [][]string{{"owner/repo", "main", "."}, {"invalid.local:81/foo", strings.Repeat("a", 40), "."}, {"owner/repo", strings.Repeat("a", 40), "%2e%2e"}} {
		p.bad(append([]string{"install", "notices", "github"}, args...)...)
	}
	p.absent(locked)
	p.link("snapshot", "linked")
	p.bad("install", "notices", "local", "linked")
	p.link("lib.rt", "snapshot/src/link.rt")
	p.bad("install", "notices", "local", "snapshot")
	p.rm("snapshot/src/link.rt")
	p.local()
	pin := p.get(locked)
	if err := os.Rename("hum_packages", "moved"); err != nil {
		t.Fatal(err)
	}
	p.link("moved", "hum_packages")
	p.bad("verify")
	p.bad("restore")
	p.rm("hum_packages")
	p.link("../moved/notices", "moved/linked")
	if err := os.Mkdir("hum_packages", 0755); err != nil {
		t.Fatal(err)
	}
	p.link("../moved/notices", installed)
	p.bad("restore")
	p.rm("hum_packages")
	for _, lock := range []string{"{", strings.Replace(pin, `"lib.rt"`, `"../escaped.rt"`, 1), strings.Replace(pin, `"source":`, `"extra": true, "source":`, 1), strings.Replace(pin, `"type":`, `"TYPE":`, 1), strings.Replace(pin, `"type":`, `"version": "", "type":`, 1)} {
		p.put(locked, lock)
		p.bad("restore")
		p.absent("hum_packages")
		if !strings.Contains(p.bad("status", "--json"), `"invalid"`) {
			t.Fatal("invalid lock accepted")
		}
	}
	p.rm(locked)
	p.put("original", pin)
	p.link("original", locked)
	p.bad("restore")
	if p.get("original") != pin {
		t.Fatal("wrote through lock link")
	}
	p.absent("escaped.rt")
}
