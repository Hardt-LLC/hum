package toolchain

import (
	_ "embed"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

//go:embed testdata/SHA256SUMS
var pinnedSums string

func TestOfflineReinstallAndMissingProof(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	base := filepath.Join(home, ".local/share/hum/rattle-3237c1496")
	file := func(name, content string, size int64) {
		t.Helper()
		n := filepath.Join(base, name)
		if err := os.MkdirAll(filepath.Dir(n), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(n, []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
		if size > 0 {
			if err := os.Truncate(n, size); err != nil {
				t.Fatal(err)
			}
		}
	}
	file(".hum-image-digest", manifestDigest+"\n", 0)
	file("bin/bazel", "", 77022209)
	file("rattle/rattle/build/rattle", "", 111869920)
	for _, n := range []string{"rattle/LICENSE", "rattle/NOTICE", "rattle/rattle/MODULE.bazel", "licenses/bazel/LICENSE", "licenses/runtime/upstream/LICENSE", "licenses/runtime/upstream/NOTICE", "rattle/rattle/build/notices/README.md", "rattle/rattle/build/notices/rattle/bootstrap/LICENSE-MUSL", "rattle/rattle/build/notices/rattle/bootstrap/LICENSE-LIBUNWIND"} {
		file(n, "x", 0)
	}
	file("rattle/rattle/build/SHA256SUMS", pinnedSums, 0)
	var proof string
	for l := range strings.Lines(pinnedSums) {
		f := strings.Fields(l)
		if strings.HasPrefix(f[1], "checked/") {
			proof = "rattle/rattle/build/" + f[1]
			file(proof, "x", 0)
		}
	}
	file("vendor/kept", "vendor", 0)
	if err := Run([]string{"install"}); err != nil {
		t.Fatal(err)
	}
	r, err := OpenInstall()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if r.Name() != base {
		t.Fatalf("reported %q, want %q", r.Name(), base)
	}
	b, err := r.ReadFile("vendor/kept")
	if string(b) != "vendor" || err != nil {
		t.Fatalf("vendor lost: %q %v", b, err)
	}
	if err := r.Remove(proof); err != nil {
		t.Fatal(err)
	}
	if err := Run([]string{"status"}); err == nil {
		t.Fatal("incomplete proof pack reported installed")
	}
}
