package toolchain

import (
	"bytes"
	"crypto/sha256"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func isolatedHome(t *testing.T) string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	p, err := parent(true)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	return p.Name()
}

func TestReuseBindsCompiledBytesToInputs(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	in := BuildInputs{Source: sha256.Sum256([]byte("count: 17")), Version: "alpha+one", Optimize: true}
	guest := []byte("guest A")
	entry, err := in.cache("--vm", guest)
	if err != nil {
		t.Fatal(err)
	}
	defer entry.dir.Close()
	// As for readVerdict, the descriptor is positioned after the disk header.
	program, err := os.CreateTemp(work, "guest-")
	if err != nil {
		t.Fatal(err)
	}
	defer program.Close()
	if _, err := program.WriteAt([]byte("image A"), 48); err != nil {
		t.Fatal(err)
	}
	if _, err := program.Seek(48, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	if err := entry.save(program, 7); err != nil {
		t.Fatal(err)
	}
	assertImage := func(f *os.File, size int64) {
		t.Helper()
		got, err := io.ReadAll(f)
		if size != 7 || err != nil || string(got) != "image A" {
			t.Fatalf("leaked framing, lost bytes or moved the caller's offset: %q size=%d err=%v", got, size, err)
		}
	}
	assertImage(program, 7)
	loaded, n, err := entry.restore(work)
	if err != nil {
		t.Fatal(err)
	}
	defer loaded.Close()
	if _, err := os.Lstat(loaded.Name()); !os.IsNotExist(err) {
		t.Fatalf("interpreted program still reachable by path: %v", err)
	}
	original, err := entry.dir.ReadFile(entry.slot)
	if err != nil {
		t.Fatal(err)
	}
	changed, upgraded, debug := in, in, in
	changed.Source = sha256.Sum256([]byte("count: 18"))
	upgraded.Version = "alpha+two"
	debug.Optimize = false
	for _, tc := range []struct {
		name, mode string
		app        BuildInputs
		initrd     []byte
	}{
		{"same-sized edit", "--vm", changed, guest},
		{"other CLI", "--vm", upgraded, guest},
		{"different recipe", "--vm", debug, guest},
		{"different compiler", "--mac", in, nil},
		{"different guest", "--vm", in, []byte("guest B")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			other, err := tc.app.cache(tc.mode, tc.initrd)
			if err != nil {
				t.Fatal(err)
			}
			defer other.dir.Close()
			if other.slot != entry.slot {
				if err := other.dir.WriteFile(other.slot, original, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if f, _, err := other.restore(work); err == nil {
				f.Close()
				t.Fatal("used another build's output")
			}
		})
	}
	// Replacing the entry cannot change a worker's already-verified bytes.
	for _, bad := range [][]byte{bytes.Replace(original, []byte("image A"), []byte("image B"), 1), original[:len(original)-1], append(original, 1)} {
		if err := entry.dir.WriteFile(entry.slot, bad, 0600); err != nil {
			t.Fatal(err)
		}
		if f, _, err := entry.restore(work); err == nil {
			f.Close()
			t.Fatal("accepted modified, truncated or appended image")
		}
	}
	assertImage(loaded, n)
}

func TestReuseDoesNotTrustLinkedOrSharedFiles(t *testing.T) {
	base := isolatedHome(t)
	work := t.TempDir()
	in := BuildInputs{Version: "alpha+one"}
	c, err := in.cache("--mac", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.dir.Close()
	p, err := os.CreateTemp(work, "image-")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if _, err := p.WriteAt([]byte("binary"), 0); err != nil {
		t.Fatal(err)
	}
	if err := c.save(p, 6); err != nil {
		t.Fatal(err)
	}
	if err := c.dir.Link(c.slot, "alias"); err != nil {
		t.Fatal(err)
	}
	reject := func() {
		t.Helper()
		if f, _, err := c.restore(work); err == nil {
			f.Close()
			t.Fatal("accepted unsafe entry")
		}
	}
	reject()
	if err := c.dir.Remove(c.slot); err != nil {
		t.Fatal(err)
	}
	if err := c.dir.Symlink("alias", c.slot); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := c.dir.Rename("alias", c.slot); err != nil {
		t.Fatal(err)
	}
	if err := c.dir.Chmod(c.slot, 0644); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := os.Chmod(filepath.Join(base, cacheKey), 0644); err != nil {
		t.Fatal(err)
	}
	if insecure, err := in.cache("--mac", nil); err == nil {
		insecure.dir.Close()
		t.Fatal("used an exposed authentication key")
	}
}
