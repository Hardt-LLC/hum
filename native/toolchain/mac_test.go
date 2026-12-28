package toolchain

import (
	"archive/tar"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestMacKitIdentity(t *testing.T) {
	for _, change := range []string{"content", "added", "link", "mode", "removed"} {
		t.Run(change, func(t *testing.T) {
			r := privateRoot(t)
			if err := unpackMac(r, archive(t, entry{"external/a", tar.TypeReg, ""})); err != nil {
				t.Fatal(err)
			}
			sum, err := macTree(r)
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
			if got, err := macTree(r); err == nil && got == sum {
				t.Fatal("accepted a changed compiler tree")
			}
		})
	}
}

func TestMacKitRejectsArchiveAliases(t *testing.T) {
	for _, bad := range [][]entry{
		{{"../a", tar.TypeReg, ""}},
		{{"external/link", tar.TypeSymlink, "a"}},
		{{"external/a", tar.TypeReg, ""}, {"external/a", tar.TypeReg, ""}},
		{{"app/src/main.rt", tar.TypeReg, ""}},
	} {
		if err := unpackMac(privateRoot(t), archive(t, bad...)); err == nil {
			t.Fatalf("accepted unsafe archive: %v", bad)
		}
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
	for _, dir := range []string{kit, filepath.Join(work, "app/src")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"app/src/main.rt", "app/preview.json", "../other", "../kit/input"} {
		path := filepath.Join(work, name)
		if err := os.WriteFile(path, []byte("input"), 0600); err != nil {
			t.Fatal(err)
		}
		cmd := macCommand(context.Background(), "/bin/cat", kit, work, "app.rtb", []string{path})
		data, err := cmd.Output()
		if name == "app/src/main.rt" || name == "../kit/input" {
			if err != nil || !bytes.Equal(data, []byte("input")) {
				t.Fatalf("compiler input %s: %q, %v", name, data, err)
			}
		} else if err == nil || len(data) != 0 {
			t.Fatalf("exposed %s outside compiler inputs", name)
		}
	}
}
