package toolchain

import (
	"archive/tar"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"hum/toolchain/internal/proof"
)

func TestMacKitIdentity(t *testing.T) {
	for _, change := range []string{"content", "added", "link", "mode", "removed"} {
		t.Run(change, func(t *testing.T) {
			r := privateRoot(t)
			if err := macCompiler.unpack(r, archive(t, entry{"external/a", tar.TypeReg, ""})); err != nil {
				t.Fatal(err)
			}
			sum, err := macCompiler.digest(r)
			if err != nil {
				t.Fatal(err)
			}
			switch change {
			case "content":
				err = r.WriteFile("external/a", []byte("y"), 0600)
			case "added":
				err = r.WriteFile("external/extra", []byte("x"), 0600)
			case "link":
				err = r.Symlink("a", "external/link")
			case "mode":
				err = r.Chmod("external/a", 0622)
			case "removed":
				err = r.Remove("external/a")
			}
			if err != nil {
				t.Fatal(err)
			}
			if got, err := macCompiler.digest(r); err == nil && got == sum {
				t.Fatal("accepted a changed compiler tree")
			}
		})
	}
}

// Also exercised by the release packer. A directory sorts before a sibling
// named "a-thing", even though '-' sorts before '/' in a flat path list.
func TestMacKitPublisherOrder(t *testing.T) {
	r := privateRoot(t)
	if err := macCompiler.unpack(r, archive(t,
		entry{"external/z", tar.TypeReg, ""}, entry{"external/a-thing", tar.TypeReg, ""},
		entry{"external/a/file", tar.TypeReg, ""}, entry{"plan.json", tar.TypeReg, ""},
	)); err != nil {
		t.Fatal(err)
	}
	if err := r.WriteFile("external/a/file", bytes.Repeat([]byte("x"), 128<<10+1), 0600); err != nil {
		t.Fatal(err)
	}
	if err := r.WriteFile("plan.json", nil, 0600); err != nil {
		t.Fatal(err)
	}
	const want = "1f03af49fae0af9286defbe1bf830e6865c5452e3971e4323b21c15cca889ad2"
	if got, err := macCompiler.digest(r); err != nil || got != want {
		t.Fatalf("cannot verify publisher's kit: %s, %v", got, err)
	}
}

func TestMacKitRejectsArchiveAliases(t *testing.T) {
	for _, bad := range [][]entry{
		{{"../a", tar.TypeReg, ""}},
		{{"external/link", tar.TypeSymlink, "a"}},
		{{"external/a", tar.TypeReg, ""}, {"external/a", tar.TypeReg, ""}},
		{{"app/src/main.rt", tar.TypeReg, ""}},
	} {
		if err := macCompiler.unpack(privateRoot(t), archive(t, bad...)); err == nil {
			t.Fatalf("accepted unsafe archive: %v", bad)
		}
	}
}

func TestMacBackendRejectsUnexpectedTools(t *testing.T) {
	for _, bad := range []entry{
		{"clang", tar.TypeReg, ""},
		{"../llc", tar.TypeReg, ""},
		{"licenses/../llc", tar.TypeReg, ""},
		{"rust-lld", tar.TypeSymlink, "/bin/sh"},
		{"plan.json", tar.TypeReg, ""},
	} {
		if err := macBackend.unpack(privateRoot(t), archive(t, bad)); err == nil {
			t.Fatalf("accepted foreign backend entry: %v", bad)
		}
	}
	r := privateRoot(t)
	if err := macBackend.unpack(r, archive(t, entry{"llc", tar.TypeReg, ""}, entry{"runtime.o", tar.TypeReg, ""})); err != nil {
		t.Fatal(err)
	}
	before, err := macBackend.digest(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.WriteFile("runtime.o", []byte("y"), 0600); err != nil {
		t.Fatal(err)
	}
	if after, err := macBackend.digest(r); err == nil && before == after {
		t.Fatal("accepted modified runtime object")
	}
	if err := r.Chmod("runtime.o", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := macBackend.digest(r); err == nil {
		t.Fatal("accepted executable runtime object")
	}
}

func TestMacBackendBoundary(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("Apple Silicon only")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	kit, build := filepath.Join(base, "kit"), filepath.Join(base, "build with spaces")
	for _, dir := range []string{kit, build} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	input, other := filepath.Join(kit, "input"), filepath.Join(base, "private")
	for _, file := range []string{input, other} {
		if err := os.WriteFile(file, []byte("checked"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	copyStep := func(dir, src, dst string) error {
		return backendStep(t.Context(), kit, "/bin", build, "cp", filepath.Join(build, dir, "out"), src, dst)
	}
	first := filepath.Join(build, "first/out")
	if err := copyStep("first", input, first); err != nil {
		t.Fatal(err)
	}
	if err := copyStep("second", other, filepath.Join(build, "second/out")); err == nil {
		t.Fatal("backend read outside the checked inputs")
	}
	if err := os.Chmod(first, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(input, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := copyStep("third", input, first); err == nil {
		t.Fatal("backend wrote outside its output directory")
	}
	if got, err := os.ReadFile(first); err != nil || string(got) != "checked" {
		t.Fatalf("backend changed an earlier product: %q, %v", got, err)
	}
}

func TestMacCompilerBoundary(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("Apple Silicon only")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	kit, work := filepath.Join(base, "kit"), filepath.Join(base, "work with spaces")
	for _, dir := range []string{kit, filepath.Join(work, "app/src"), filepath.Join(work, proof.AppOut)} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	// The three source actions can run together. No action may read a
	// sibling's in-progress output, including proof scratch files.
	for _, name := range []string{
		"app/src/main.rt", "app/preview.json", "../other", "../kit/input",
		proof.AppOut + "/app.rtb", proof.AppOut + "/app.rtg", proof.AppOut + "/app.theorem",
		proof.AppOut + "/app.tests.theorem", proof.AppOut + "/app.theorem.cache/item",
	} {
		path := filepath.Join(work, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("input"), 0600); err != nil {
			t.Fatal(err)
		}
		for _, product := range []string{"app.rtb", "app.tests.theorem", "app.theorem", "app.verdict"} {
			cmd := macCommand(context.Background(), "/bin/cat", kit, work, product, []string{path})
			data, err := cmd.Output()
			allowed := name == "app/src/main.rt" || name == "../kit/input" ||
				name == proof.AppOut+"/"+product || name == proof.AppOut+"/"+product+".cache/item" ||
				product == "app.rtb" && name == proof.AppOut+"/app.rtg"
			if product == "app.verdict" {
				allowed = name == "../kit/input" || name == proof.AppOut+"/app.rtb" || name == proof.AppOut+"/app.theorem"
			}
			if allowed {
				if err != nil || !bytes.Equal(data, []byte("input")) {
					t.Fatalf("%s input %s: %q, %v", product, name, data, err)
				}
			} else if err == nil || len(data) != 0 {
				t.Fatalf("%s read undeclared input %s", product, name)
			}
		}
	}
}
