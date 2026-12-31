package toolchain

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"runtime"
	"syscall"
	"time"
)

// BuildInputs comes from the CLI's private, audited snapshot, not a project
// manifest. Optimize distinguishes the counter from the inbox build recipe.
type BuildInputs struct {
	Source   [sha256.Size]byte
	Version  string
	Optimize bool
	Fresh    bool
}

// Cache only completed compiler results, never whole scratch directories,
// preview data, access decisions or failures. The caller checks the installed
// kit first and rechecks the snapshot before publishing or running either path.
func (b BuildInputs) compile(ctx context.Context, mode, work string, guest []byte, run func(*buildCache) (*os.File, int64, error)) (*os.File, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if b.Fresh || b.Version == "" {
		return run(nil)
	}
	c, err := b.cache(mode, guest)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Private build cache unavailable; compiling from source.")
		return run(nil)
	}
	defer c.dir.Close()
	if release := c.reserve(ctx); release != nil {
		defer release()
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if program, size := c.lookup(work, "compiler"); program != nil {
		return program, size, nil
	}
	program, size, err := run(c)
	if err == nil && ctx.Err() == nil {
		if saveErr := c.save(program, size); saveErr != nil {
			fmt.Fprintln(os.Stderr, "Could not save the build cache; using the new build directly.")
		}
	}
	return program, size, err
}

const cacheKey = ".checked-build-key"

type cacheEntry struct {
	slot    string
	id      [sha256.Size]byte
	verdict [sha256.Size]byte // Only set after both Mac theorem stages succeed.
}

type buildCache struct {
	cacheEntry
	theorem cacheEntry
	dir     *os.Root
	native  bool
	key     [sha256.Size]byte
	recipe  [sha256.Size]byte
}

// Two programs per starter and target, so undoing one edit can hit. Only the
// application theorem has identical inputs for both Apple Silicon outputs.
func (b BuildInputs) cache(mode string, guest []byte) (*buildCache, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	scope := func(action string) hash.Hash {
		h := sha256.New()
		fmt.Fprintf(h, "hum-build-v2\x00%s\x00%s\x00%s/%s\x00%s\x00%t\x00%s\x00", cwd, b.Version, runtime.GOOS, runtime.GOARCH, action, b.Optimize, LibraryDigest)
		return h
	}
	starter := "-inbox"
	if b.Optimize {
		starter = "-counter"
	}
	c := &buildCache{native: mode == "--mac-native"}
	h := scope(mode)
	switch mode {
	case "--vm":
		_, image := kernel()
		fmt.Fprint(h, diskDigest, image.sum, vfkit.sum)
		h.Write(guest)
	case "--mac", "--mac-native":
		// The pinned plan uses the same application theorem action before
		// target-specific verdict flags, code generation and linking.
		app := scope("mac-theorem")
		fmt.Fprint(app, macTreeDigest)
		app.Write(b.Source[:])
		app.Sum(c.theorem.id[:0])
		c.theorem.slot = "mac-theorem" + starter
		fmt.Fprint(h, macTreeDigest)
		if mode == "--mac-native" {
			fmt.Fprint(h, backendTreeDigest)
		}
	default:
		return nil, fs.ErrInvalid
	}
	p, err := parent(false)
	if err != nil {
		return nil, err
	}
	defer p.Close()
	const name = "checked-builds"
	if err := p.Mkdir(name, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	c.slot = mode[2:] + starter
	h.Sum(c.recipe[:0])
	h.Write(b.Source[:])
	h.Sum(c.id[:0])
	c.dir, err = openDir(p, name, true)
	if err != nil {
		return nil, err
	}
	if err := c.readKey(p); err != nil {
		c.dir.Close()
		return nil, err
	}
	return c, nil
}

// A save can start both dev and an agent's test changed. Coordinate only
// identical compiler inputs, never share a worker, diagnostics or test results.
// The lock is a scheduling hint: even the next owner must authenticate the
// completed image, or compile independently if nothing was published.
func (c *buildCache) reserve(ctx context.Context) func() {
	name := fmt.Sprintf(".building-%x", c.id)
	lock, err := c.dir.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if errors.Is(err, fs.ErrExist) {
		var size int64
		lock, size, err = privateFile(c.dir, name)
		if err == nil && size != 0 {
			lock.Close()
			return nil
		}
	}
	if err != nil {
		return nil
	}
	fd := int(lock.Fd())
	err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
	if err == syscall.EWOULDBLOCK {
		fmt.Fprintln(os.Stderr, "Waiting for a checked build of these inputs.")
		tick := time.NewTicker(50 * time.Millisecond)
		defer tick.Stop()
		limit := time.NewTimer(time.Minute)
		defer limit.Stop()
		for err == syscall.EWOULDBLOCK {
			select {
			case <-ctx.Done():
				lock.Close()
				return nil
			case <-limit.C:
				lock.Close()
				return nil
			case <-tick.C:
				err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
			}
		}
	}
	if err != nil {
		lock.Close()
		return nil
	}
	return func() {
		// Waiters may hold an unlinked inode. Never remove a later owner's
		// reservation. On a crash the kernel releases the lock itself.
		held, err := lock.Stat()
		if err == nil {
			if current, err := c.dir.Lstat(name); err == nil && os.SameFile(held, current) {
				c.dir.Remove(name)
			}
		}
		lock.Close()
	}
}

// Hash each file separately so changing the boundary between two inputs is
// never a hit. Callers supply only sealed outputs of earlier sandbox steps.
func (c *buildCache) actionID(paths ...string) ([sha256.Size]byte, error) {
	var id [sha256.Size]byte
	h := sha256.New()
	h.Write(c.recipe[:])
	for _, path := range paths {
		f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return id, err
		}
		part := sha256.New()
		_, err = io.Copy(part, f)
		if err = errors.Join(err, f.Close()); err != nil {
			return id, err
		}
		h.Write(part.Sum(nil))
	}
	h.Sum(id[:0])
	return id, nil
}

func (c *buildCache) lookup(work, step string) (*os.File, int64) {
	program, size, err := c.restore(work)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			fmt.Fprintln(os.Stderr, "Ignored an invalid cached build; compiling from source.")
		}
		return nil, 0
	}
	fmt.Fprintf(os.Stderr, "Reused checked build for identical %s inputs.\n", step)
	if c.native {
		fmt.Fprintln(os.Stderr, "The experimental ARM64 backend is not formally verified.")
	}
	return program, size
}

// The key lives outside the cache and both compiler sandboxes. As with the
// installed CLI, a process already controlling the user's account is trusted.
func (c *buildCache) readKey(p *os.Root) error {
	f, n, err := privateFile(p, cacheKey)
	if errors.Is(err, fs.ErrNotExist) {
		f, err := p.OpenFile(cacheKey, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err // Another first build can safely proceed without caching.
		}
		rand.Read(c.key[:])
		_, err = f.Write(c.key[:])
		return errors.Join(err, f.Close())
	}
	if err != nil {
		return err
	}
	defer f.Close()
	if n != int64(len(c.key)) {
		return errIntegrity
	}
	_, err = io.ReadFull(f, c.key[:])
	return err
}

func privateFile(dir *os.Root, name string) (*os.File, int64, error) {
	f, st, err := ownedFile(dir, name)
	if err != nil {
		return nil, 0, err
	}
	if st.Mode() != 0600 {
		f.Close()
		return nil, 0, errIntegrity
	}
	return f, st.Size(), nil
}

func ownedFile(dir *os.Root, name string) (*os.File, fs.FileInfo, error) {
	before, err := dir.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, errIntegrity
	}
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil || !os.SameFile(before, st) || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
		f.Close()
		return nil, nil, errIntegrity
	}
	return f, st, nil
}

// Authenticate the format and slot as well as both IDs and the payload. An
// object file can never be substituted for a program or a different module.
func (c *buildCache) authenticator(slot string) hash.Hash {
	mac := hmac.New(sha256.New, c.key[:])
	fmt.Fprintf(mac, "hum-record-v2\x00%s\x00", slot)
	return mac
}

// The VM descriptor starts after a disk envelope. Neither copy that header nor
// advance the caller's position: preview inherits the very same descriptor.
func (c *buildCache) save(program *os.File, size int64) error {
	start, err := program.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	// Evict the older completed build. Timestamps only select a destination;
	// neither they nor a concurrent writer can authorize a cache hit.
	entry := c.cacheEntry
	if first, err := c.dir.Lstat(c.slot); err == nil {
		second, err := c.dir.Lstat(c.slot + "-2")
		if errors.Is(err, fs.ErrNotExist) || err == nil && second.ModTime().Before(first.ModTime()) {
			entry.slot += "-2"
		}
	}
	return c.store(entry, io.NewSectionReader(program, start, size), size)
}

func (c *buildCache) store(entry cacheEntry, src io.Reader, size int64) error {
	name := ".writing-" + rand.Text()
	f, err := c.dir.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer c.dir.Remove(name)
	mac := c.authenticator(entry.slot)
	w := io.MultiWriter(f, mac)
	if _, err = w.Write(entry.id[:]); err == nil {
		_, err = w.Write(entry.verdict[:])
	}
	if err == nil {
		_, err = io.CopyN(w, src, size)
	}
	if err == nil {
		_, err = f.Write(mac.Sum(nil))
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return c.dir.Rename(name, entry.slot)
}

func (c *buildCache) materialize(entry cacheEntry, work string, limit int64) (string, int64, error) {
	f, n, err := privateFile(c.dir, entry.slot)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	size := n - 3*sha256.Size
	if size <= 0 || size > limit {
		return "", 0, errIntegrity
	}
	var id, verdict, tag [sha256.Size]byte
	if _, err := io.ReadFull(f, id[:]); err != nil {
		return "", 0, err
	}
	if _, err := io.ReadFull(f, verdict[:]); err != nil {
		return "", 0, err
	}
	if entry.verdict == [sha256.Size]byte{} {
		if id != entry.id {
			return "", 0, fs.ErrNotExist
		}
	} else if verdict != entry.verdict {
		return "", 0, fs.ErrNotExist
	}
	// Authenticate the bytes being copied, not a path we would reopen later.
	// No cache file is ever mapped, made executable or passed to a worker.
	out, err := os.CreateTemp(work, "image-")
	if err != nil {
		return "", 0, err
	}
	mac := c.authenticator(entry.slot)
	mac.Write(id[:])
	mac.Write(verdict[:])
	_, err = io.CopyN(io.MultiWriter(out, mac), f, size)
	if err = errors.Join(err, out.Close()); err != nil {
		os.Remove(out.Name())
		return "", 0, err
	}
	if _, err := io.ReadFull(f, tag[:]); err != nil || !hmac.Equal(mac.Sum(nil), tag[:]) {
		os.Remove(out.Name())
		return "", 0, errIntegrity
	}
	return out.Name(), size, nil
}

func (c *buildCache) restore(work string) (*os.File, int64, error) {
	path, size, err := c.materialize(c.cacheEntry, work, resultSize)
	if err != nil {
		firstErr := err
		other := c.cacheEntry
		other.slot += "-2"
		path, size, err = c.materialize(other, work, resultSize)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, 0, firstErr
		}
		if err != nil {
			return nil, 0, err
		}
	}
	defer func() {
		if path != "" {
			os.Remove(path)
		}
	}()
	if c.native {
		app, size, err := openMacApp(path)
		if err == nil {
			path = "" // The worker needs a private path until the stage closes.
		}
		return app, size, err
	}
	app, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	if err := os.Remove(path); err != nil {
		app.Close()
		return nil, 0, err
	}
	path = ""
	return app, size, nil
}
