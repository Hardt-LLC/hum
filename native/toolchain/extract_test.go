package toolchain

import (
	"archive/tar"
	"bytes"
	"errors"
	"io/fs"
	"os"
	"testing"
)

type entry struct {
	name   string
	kind   byte
	target string
}

func archive(t *testing.T, entries ...entry) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Typeflag: e.kind, Mode: 07777, Linkname: e.target}
		if e.kind == tar.TypeReg {
			h.Size = 1
		}
		if err := w.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Size != 0 {
			if _, err := w.Write([]byte("x")); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return &buf
}

func privateRoot(t *testing.T) *os.Root {
	t.Helper()
	r, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r
}

func TestSourceLinkAndNotice(t *testing.T) {
	r := privateRoot(t)
	x := extractor{root: r}
	if err := x.unpack(archive(t, entry{"opt/rattle/rattle/antt/lib", tar.TypeSymlink, "../../antt/lib"}, entry{"etc/hosts", tar.TypeReg, ""}, entry{"opt/licenses/bazel/LICENSE", tar.TypeReg, ""})); err != nil {
		t.Fatal(err)
	}
	if err := x.unpack(archive(t, entry{"opt/rattle/antt/lib/src", tar.TypeReg, ""}, entry{"usr/local/bin/bazel", tar.TypeReg, ""})); err != nil {
		t.Fatal(err)
	}
	if err := x.finishLinks(); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"rattle/rattle/antt/lib/src", "licenses/bazel/LICENSE", "bin/bazel"} {
		b, err := r.ReadFile(n)
		if string(b) != "x" || err != nil {
			t.Fatalf("%s: %q %v", n, b, err)
		}
		s, err := r.Stat(n)
		if err != nil || s.Mode() != 0700 {
			t.Fatalf("unexpected extracted mode: %v %v", s, err)
		}
	}
	if _, err := r.Stat("etc/hosts"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("unrelated path: %v", err)
	}
}

func TestRefuseUnsafeMembers(t *testing.T) {
	for name, entries := range map[string][]entry{
		"traversal":    {{"opt/rattle/../wrong", tar.TypeReg, ""}},
		"hardlink":     {{"opt/rattle/a", tar.TypeLink, "opt/rattle/b"}},
		"escape":       {{"opt/rattle/a", tar.TypeSymlink, "../outside"}},
		"alias parent": {{"opt/rattle/a", tar.TypeSymlink, "b"}, {"opt/rattle/a/file", tar.TypeReg, ""}},
		"duplicate":    {{"opt/rattle/a", tar.TypeReg, ""}, {"opt/rattle/a", tar.TypeReg, ""}},
		"fifo":         {{"opt/rattle/a", tar.TypeFifo, ""}},
	} {
		t.Run(name, func(t *testing.T) {
			r := privateRoot(t)
			x := extractor{root: r}
			err := x.unpack(archive(t, entries...))
			if err == nil {
				err = x.finishLinks()
			}
			if err == nil {
				t.Fatal("accepted unsafe layer")
			}
		})
	}
}

func TestCorruptLayerNotOpened(t *testing.T) {
	r := privateRoot(t)
	x := extractor{root: r}
	err := x.layer(bytes.NewBufferString("bad"), descriptor{Digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", Size: 3})
	if !errors.Is(err, errIntegrity) {
		t.Fatalf("expected digest rejection before gzip: %v", err)
	}
	entries, err := fs.ReadDir(r.FS(), ".")
	if err != nil || len(entries) != 0 {
		t.Fatalf("left files: %v %v", entries, err)
	}
}
