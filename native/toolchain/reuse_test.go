package toolchain

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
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

// The watcher and the agent use independent cache handles and private stages.
// Only a completed, authenticated image can cross that boundary.
func TestReuseConcurrentEdit(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	image, err := os.CreateTemp(work, "program-")
	if err != nil {
		t.Fatal(err)
	}
	defer image.Close()
	const body = "checked revision"
	if _, err := image.WriteAt([]byte(body), 0); err != nil {
		t.Fatal(err)
	}
	in := BuildInputs{Version: "v1", Source: sha256.Sum256([]byte("edit"))}
	synctest.Test(t, func(t *testing.T) {
		started, finish := make(chan struct{}), make(chan struct{})
		leader := make(chan error, 1)
		go func() {
			_, _, err := in.compile(t.Context(), "--mac", work, nil, func(*buildCache) (*os.File, int64, error) {
				close(started)
				<-finish
				return image, int64(len(body)), nil
			})
			leader <- err
		}()
		<-started

		miss := errors.New("independent compilation")
		check := func(ctx context.Context, inputs BuildInputs) error {
			f, size, err := inputs.compile(ctx, "--mac", work, nil, func(*buildCache) (*os.File, int64, error) {
				return nil, 0, miss
			})
			if err != nil {
				return err
			}
			defer f.Close()
			got, err := io.ReadAll(f)
			if err != nil || size != int64(len(body)) || string(got) != body {
				return errors.New("received the wrong revision")
			}
			return nil
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		cancelled, agent := make(chan error, 1), make(chan error, 1)
		go func() { cancelled <- check(ctx, in) }()
		go func() { agent <- check(t.Context(), in) }()
		synctest.Wait()
		cancel()
		if err := <-cancelled; !errors.Is(err, context.Canceled) {
			t.Errorf("cancelled waiter: %v", err)
		}
		// Neither a different source nor --fresh should wait on the edit.
		other, fresh := in, in
		other.Source = sha256.Sum256([]byte("next edit"))
		fresh.Fresh = true
		for _, input := range []BuildInputs{other, fresh} {
			start := time.Now()
			if err := check(t.Context(), input); !errors.Is(err, miss) || time.Since(start) != 0 {
				t.Errorf("independent compile waited or reused an image: %v", err)
			}
		}
		close(finish)
		if err := <-leader; err != nil {
			t.Fatal(err)
		}
		if err := <-agent; err != nil {
			t.Fatal(err)
		}
	})
}

func TestReuseInterruptedProducer(t *testing.T) {
	isolatedHome(t)
	work := t.TempDir()
	in := BuildInputs{Version: "v1", Source: sha256.Sum256([]byte("unverified"))}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		first, second := make(chan error, 1), make(chan error, 1)
		ready := make(chan struct{})
		go func() {
			_, _, err := in.compile(ctx, "--vm", work, nil, func(*buildCache) (*os.File, int64, error) {
				close(ready)
				<-ctx.Done()
				return nil, 0, ctx.Err()
			})
			first <- err
		}()
		<-ready
		denied := CompilerError("false postcondition")
		go func() {
			_, _, err := in.compile(t.Context(), "--vm", work, nil, func(*buildCache) (*os.File, int64, error) {
				if ctx.Err() == nil {
					return nil, 0, errors.New("started a second VM while the first was still active")
				}
				return nil, 0, denied
			})
			second <- err
		}()
		synctest.Wait()
		cancel()
		if err := <-first; !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		if err := <-second; !errors.Is(err, denied) {
			t.Fatalf("expected the new caller's own diagnostic: %v", err)
		}
	})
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

func TestReuseMacTheoremAcrossOutputs(t *testing.T) {
	isolatedHome(t)
	open := func(in BuildInputs, target string) *buildCache {
		t.Helper()
		c, err := in.cache(target, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.dir.Close() })
		return c
	}
	in := BuildInputs{Version: "v1", Source: sha256.Sum256([]byte("route A"))}
	native := open(in, "--mac-native")
	build := t.TempDir()
	if err := os.WriteFile(filepath.Join(build, "app.theorem"), []byte("proof A"), 0400); err != nil {
		t.Fatal(err)
	}
	if err := native.saveTheorem(build); err != nil {
		t.Fatal(err)
	}
	restore := func(c *buildCache, want bool) {
		t.Helper()
		dir := t.TempDir()
		hit, err := c.restoreTheorem(dir)
		if err != nil || hit != want {
			t.Fatalf("restore: got hit=%t, err=%v, want hit=%t", hit, err, want)
		}
		if !want {
			if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
				t.Fatalf("unverified bytes in private stage: %v, %v", files, err)
			}
			return
		}
		path := filepath.Join(dir, "app.theorem")
		if got, err := os.ReadFile(path); err != nil || string(got) != "proof A" {
			t.Fatalf("wrong restored theorem: %q, %v", got, err)
		}
		if st, err := os.Lstat(path); err != nil || st.Mode() != 0400 {
			t.Fatalf("unsealed theorem: %v, %v", st, err)
		}
	}

	linux := open(in, "--mac")
	restore(linux, true)
	changed, upgraded, otherStarter := in, in, in
	changed.Source = sha256.Sum256([]byte("route B"))
	upgraded.Version = "v2"
	otherStarter.Optimize = true
	edit := open(changed, "--mac")
	restore(edit, false)
	restore(open(upgraded, "--mac"), false)
	restore(open(otherStarter, "--mac"), false)
	t.Chdir(t.TempDir())
	restore(open(in, "--mac"), false)

	record, err := native.dir.ReadFile(native.theorem.slot)
	if err != nil {
		t.Fatal(err)
	}
	// Neither changing the bytes nor relabeling a real proof for a new
	// snapshot can put that proof in front of the final verifier.
	forged := bytes.Replace(record, native.theorem.id[:], edit.theorem.id[:], 1)
	if err := native.dir.WriteFile(native.theorem.slot, forged, 0600); err != nil {
		t.Fatal(err)
	}
	restore(edit, false)
	record[len(record)-sha256.Size-1] ^= 1
	if err := native.dir.WriteFile(native.theorem.slot, record, 0600); err != nil {
		t.Fatal(err)
	}
	restore(linux, false)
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
	path, _, err := c.materialize(original, work, resultSize)
	if err != nil {
		t.Fatal(err)
	}
	reject := func(entry cacheEntry) {
		t.Helper()
		if _, _, err := c.materialize(entry, work, resultSize); err == nil {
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

// Match the private compiler scratch directory regardless of the host umask.
func proofDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "app.theorem.cache")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestReuseProofPiecesAcrossEdits(t *testing.T) {
	isolatedHome(t)
	open := func(version, source string) *buildCache {
		t.Helper()
		c, err := (BuildInputs{Version: version, Source: sha256.Sum256([]byte(source))}).cache("--mac-native", nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.dir.Close() })
		return c
	}
	const first = "Rattle-app-crate-needs.piece'0.oantt"
	const second = "Rattle-app-crate-needs.piece'1.oantt"
	const third = "Rattle-app-crate-needs.piece'2.oantt"
	before := open("v1", "source A")
	dir := proofDir(t)
	for _, name := range []string{first, second, third, "Program.oantt", "judged", "Rattle-app-crate-needs.piece'99999.oantt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("proof "+name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	pieces := theoremPieces{cache: before, dir: dir}
	if err := os.Chmod(filepath.Join(dir, first), 0644); err != nil {
		t.Fatal(err)
	}
	fault := filepath.Join(dir, "fault")
	if err := os.WriteFile(fault, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := pieces.save(t.Context()); err == nil {
		t.Fatal("promoted proof pieces after an internal verifier fault")
	}
	if files, err := os.ReadDir(before.dir.Name()); err != nil || len(files) != 0 {
		t.Fatalf("persisted faulted artifacts: %v, %v", files, err)
	}
	if err := os.Remove(fault); err != nil {
		t.Fatal(err)
	}
	if err := pieces.save(t.Context()); err != nil {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(before.dir.Name()); err != nil || len(files) != 3 {
		t.Fatalf("cached unrelated compiler state: %v, %v", files, err)
	}
	// Swapping two authentic records or changing a byte must not inject
	// anything into the next compiler's scratch directory.
	one, _, _ := pieces.piece(0)
	two, _, _ := pieces.piece(1)
	three, _, _ := pieces.piece(2)
	record, err := before.dir.ReadFile(one.slot)
	if err != nil {
		t.Fatal(err)
	}
	if err := before.dir.WriteFile(two.slot, record, 0600); err != nil {
		t.Fatal(err)
	}
	corrupt, err := before.dir.ReadFile(three.slot)
	if err != nil {
		t.Fatal(err)
	}
	corrupt[len(corrupt)-1] ^= 1
	if err := before.dir.WriteFile(three.slot, corrupt, 0600); err != nil {
		t.Fatal(err)
	}
	restore := func(c *buildCache, want int) *theoremPieces {
		t.Helper()
		next := &theoremPieces{cache: c, dir: proofDir(t)}
		if err := next.restore(t.Context()); err != nil {
			t.Fatal(err)
		}
		if files, err := os.ReadDir(next.dir); err != nil || len(files) != want {
			t.Fatalf("unexpected proof inputs: %v, %v", files, err)
		}
		return next
	}
	restore(open("v2", "source A"), 0)
	after := restore(open("v1", "source B"), 1)
	if got, err := os.ReadFile(filepath.Join(after.dir, first)); err != nil || string(got) != "proof "+first {
		t.Fatalf("missing authenticated piece: %q, %v", got, err)
	}
	if err := before.dir.Remove(one.slot); err != nil {
		t.Fatal(err)
	}
	if err := after.save(t.Context()); err != nil {
		t.Fatal(err)
	}
	// A restored piece that Rattle left untouched should not be re-published.
	restore(before, 0)
}

func TestReuseDeclarationsStayWithTheirModule(t *testing.T) {
	isolatedHome(t)
	input := BuildInputs{Version: "v1"}
	open := func() *theoremPieces {
		t.Helper()
		c, err := input.cache("--mac-native", nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.dir.Close() })
		p := &theoremPieces{cache: c, dir: proofDir(t)}
		if err := p.restore(t.Context()); err != nil {
			t.Fatal(err)
		}
		return p
	}
	write := func(p *theoremPieces, path, body string) {
		t.Helper()
		dest := filepath.Join(p.dir, path)
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dest+".new", []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(dest+".new", dest); err != nil {
			t.Fatal(err)
		}
	}
	const source = "Rattle-app-crate-src.piece'1.oantt"
	const group = "Rattle-app-crate-gathered.piece'81234.oantt"
	const decl = "records/Rattle-app-crate-gathered.piece'81234.decls.oantt"
	const needs = "records/Rattle-app-crate-needs.piece'7.decls.oantt"
	const unrelated = "records/Program.decls.oantt"
	const judged = "records/judged"
	first := open()
	for _, path := range []string{source, group, decl, needs, unrelated, judged} {
		write(first, path, "from A: "+path)
	}
	if err := first.save(t.Context()); err != nil {
		t.Fatal(err)
	}
	original, err := first.cache.dir.ReadFile(first.catalog().slot)
	if err != nil {
		t.Fatal(err)
	}
	input.Source = sha256.Sum256([]byte("edit B"))
	next := open()
	check := func(p *theoremPieces, path, want string) {
		t.Helper()
		got, err := os.ReadFile(filepath.Join(p.dir, path))
		if want == "" && os.IsNotExist(err) {
			return
		}
		if err != nil || string(got) != want || want == "" {
			t.Fatalf("%s: got %q (%v), want %q", path, got, err, want)
		}
	}
	for _, path := range []string{source, group, decl, needs} {
		check(next, path, "from A: "+path)
	}
	check(next, unrelated, "")
	check(next, judged, "")
	// An edit can add a pack before an existing one in directory order.
	// Moving an old record into a different slot must not relabel it.
	const added = "records/Rattle-app-crate-gathered.decls.oantt"
	write(next, added, "new pack")
	write(next, decl, "updated pack")
	if err := next.save(t.Context()); err != nil {
		t.Fatal(err)
	}
	edited := open()
	check(edited, added, "new pack")
	check(edited, decl, "updated pack")
	check(edited, needs, "from A: "+needs)
	// AnTT trusts record provenance. Damage to a single pack must not
	// expose its bytes or prevent reuse of the other verified inputs.
	for i, name := range edited.extras {
		if name != needs {
			continue
		}
		entry, _, _ := edited.piece(pieceSlots + 1 + i)
		data, err := edited.cache.dir.ReadFile(entry.slot)
		if err != nil {
			t.Fatal(err)
		}
		data[len(data)-1] ^= 1
		if err := edited.cache.dir.WriteFile(entry.slot, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	damaged := open()
	check(damaged, needs, "")
	check(damaged, decl, "updated pack")
	// Mix files from two legitimate publications for this project, as
	// can happen if a writer stops before it publishes its new index.
	if err := next.cache.dir.WriteFile(next.catalog().slot, original, 0600); err != nil {
		t.Fatal(err)
	}
	mixed := open()
	check(mixed, decl, "")
	check(mixed, needs, "")
	input.Version = "v2"
	check(open(), source, "")
}

func TestReuseRejectsLinkedRecordDirectory(t *testing.T) {
	isolatedHome(t)
	c, err := (BuildInputs{Version: "v1"}).cache("--mac", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.dir.Close()
	p := theoremPieces{cache: c, dir: proofDir(t)}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "Rattle-app-crate-src.decls.oantt"), []byte("untrusted"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(p.dir, "records")); err != nil {
		t.Fatal(err)
	}
	if err := p.save(t.Context()); err == nil {
		t.Fatal("accepted a linked record directory")
	}
}

func TestReuseProofExcludesLinksAndOversizedRecords(t *testing.T) {
	isolatedHome(t)
	c, err := (BuildInputs{Version: "v1"}).cache("--mac", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.dir.Close()
	p := theoremPieces{cache: c, dir: proofDir(t)}
	entry, name, _ := p.piece(0)
	data := bytes.Repeat([]byte("x"), maxPieceSize+1)
	if err := c.store(entry, bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
	if err := p.restore(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(p.dir, name)); !os.IsNotExist(err) {
		t.Fatalf("restored oversized piece: %v", err)
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("not a proof"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(p.dir, name)); err != nil {
		t.Fatal(err)
	}
	if err := p.save(t.Context()); !errors.Is(err, errIntegrity) {
		t.Fatalf("linked proof must fail integrity checks: %v", err)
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
