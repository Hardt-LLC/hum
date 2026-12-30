package toolchain

import (
	"bytes"
	"crypto/sha256"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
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

func TestReuseAfterUndoAndEviction(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	revision := func(source string) *buildCache {
		t.Helper()
		in := BuildInputs{Version: "v1", Source: sha256.Sum256([]byte(source))}
		c, err := in.cache("--vm", []byte("guest"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.dir.Close() })
		return c
	}
	save := func(c *buildCache, text string) {
		t.Helper()
		f, err := os.CreateTemp(work, "program-")
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.WriteAt([]byte(text), 0); err != nil {
			t.Fatal(err)
		}
		if err := c.save(f, int64(len(text))); err != nil {
			t.Fatal(err)
		}
	}
	check := func(c *buildCache, want string) {
		t.Helper()
		f, n, err := c.restore(work)
		if err != nil {
			if want != "" {
				t.Fatal(err)
			}
			return
		}
		defer f.Close()
		if got, err := io.ReadAll(f); err != nil || want == "" || string(got) != want || n != int64(len(want)) {
			t.Fatalf("restored %q, want %q: %v", got, want, err)
		}
	}
	a, b, c := revision("one"), revision("two"), revision("three")
	save(a, "first")
	// Set eviction order explicitly, even on a coarse filesystem clock.
	old := time.Unix(1000, 0)
	if err := os.Chtimes(filepath.Join(a.dir.Name(), a.slot), old, old); err != nil {
		t.Fatal(err)
	}
	save(b, "second")
	check(a, "first")
	check(b, "second")
	check(c, "")
	save(c, "third")
	check(a, "")
	check(b, "second")
	check(c, "third")
	// An older program needs its own valid tag, not just a matching ID.
	other := b.slot + "-2"
	record, err := b.dir.ReadFile(other)
	if err != nil {
		t.Fatal(err)
	}
	record = bytes.Replace(record, []byte("second"), []byte("forged"), 1)
	if err := b.dir.WriteFile(other, record, 0600); err != nil {
		t.Fatal(err)
	}
	check(b, "")
	check(c, "third")
}

func TestReuseVerdictRequiresBothCheckedInputs(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	bodies, theorem := filepath.Join(work, "app.rtb"), filepath.Join(work, "app.theorem")
	in := BuildInputs{Version: "v1", Source: sha256.Sum256([]byte("first"))}
	open := func(b BuildInputs, code, proof string) *buildCache {
		t.Helper()
		c, err := b.cache("--mac", nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.dir.Close() })
		if err := os.WriteFile(bodies, []byte(code), 0400); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(theorem, []byte(proof), 0400); err != nil {
			t.Fatal(err)
		}
		c.verdict, err = c.actionID(bodies, theorem)
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{bodies, theorem} {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}
		return c
	}
	first := open(in, "ab", "c")
	if err := first.store(first.cacheEntry, bytes.NewBufferString("checked"), 7); err != nil {
		t.Fatal(err)
	}
	in.Source = sha256.Sum256([]byte("second"))
	check := func(c *buildCache, hit bool) {
		t.Helper()
		f, _, err := c.restore(work)
		if !hit {
			if err == nil {
				f.Close()
				t.Fatal("used an executable without matching verified inputs")
			}
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if got, err := io.ReadAll(f); err != nil || string(got) != "checked" {
			t.Fatalf("wrong executable: %q, %v", got, err)
		}
	}
	check(open(in, "ab", "c"), true)
	check(open(in, "xy", "c"), false)
	check(open(in, "ab", "d"), false)
	check(open(in, "a", "bc"), false)
	other := in
	other.Version = "v2"
	check(open(other, "ab", "c"), false)
	// Even a matching replacement verdict ID must not authorize another image.
	tampered := open(in, "xy", "z")
	record, err := first.dir.ReadFile(first.slot)
	if err != nil {
		t.Fatal(err)
	}
	record = bytes.Replace(record, first.verdict[:], tampered.verdict[:], 1)
	if err := first.dir.WriteFile(first.slot, record, 0600); err != nil {
		t.Fatal(err)
	}
	check(tampered, false)
	check(first, false)
}

func TestReuseObjectAuthenticatesModuleAndSlot(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	c, err := (BuildInputs{Version: "v1"}).cache("--mac-native", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.dir.Close()
	ir := filepath.Join(work, "000.ll")
	module := func(text string) cacheEntry {
		t.Helper()
		if err := os.WriteFile(ir, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		id, err := c.actionID(ir)
		if err != nil {
			t.Fatal(err)
		}
		return cacheEntry{slot: c.slot + "-000", id: id}
	}
	original := module("return 1")
	if err := c.store(original, bytes.NewBufferString("object A"), 8); err != nil {
		t.Fatal(err)
	}
	path, _, err := c.materialize(original, work)
	if err != nil {
		t.Fatal(err)
	}
	reject := func(entry cacheEntry) {
		t.Helper()
		if _, _, err := c.materialize(entry, work); err == nil {
			t.Fatal("reused the wrong object")
		}
	}
	reject(module("return 2"))
	record, err := c.dir.ReadFile(original.slot)
	if err != nil {
		t.Fatal(err)
	}
	other := original
	other.slot = c.slot
	if err := c.dir.WriteFile(other.slot, record, 0600); err != nil {
		t.Fatal(err)
	}
	reject(other)
	if err := c.dir.WriteFile(original.slot, bytes.Replace(record, []byte("object A"), []byte("object B"), 1), 0600); err != nil {
		t.Fatal(err)
	}
	reject(original)
	if got, err := os.ReadFile(path); err != nil || string(got) != "object A" {
		t.Fatalf("cached bytes changed after authentication: %q, %v", got, err)
	}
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
