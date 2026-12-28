package toolchain

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"runtime"
	"syscall"
)

// BuildInputs comes from the CLI's private, audited snapshot, not a project
// manifest. Optimize distinguishes the counter from the inbox build recipe.
type BuildInputs struct {
	Source   [sha256.Size]byte
	Version  string
	Optimize bool
	Fresh    bool
}

// Cache only completed compiler results, never proof scratch directories,
// preview data, access decisions or failures. The caller checks the installed
// kit first and rechecks the snapshot before publishing or running either path.
func (b BuildInputs) compile(ctx context.Context, mode, work string, guest []byte, run func() (*os.File, int64, error)) (*os.File, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if b.Fresh || b.Version == "" {
		return run()
	}
	c, err := b.cache(mode, guest)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Private build cache unavailable; compiling from source.")
		return run()
	}
	defer c.dir.Close()
	if program, size, err := c.restore(work); err == nil {
		fmt.Fprintln(os.Stderr, "Reused checked build for identical compiler inputs.")
		if c.native {
			fmt.Fprintln(os.Stderr, "The experimental ARM64 backend is not formally verified.")
		}
		return program, size, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		fmt.Fprintln(os.Stderr, "Ignored an invalid cached build; compiling from source.")
	}
	program, size, err := run()
	if err == nil && ctx.Err() == nil {
		if saveErr := c.save(program, size); saveErr != nil {
			fmt.Fprintln(os.Stderr, "Could not save the build cache; using the new build directly.")
		}
	}
	return program, size, err
}

const cacheKey = ".checked-build-key"

type buildCache struct {
	dir    *os.Root
	slot   string
	native bool
	id     [sha256.Size]byte
	key    [sha256.Size]byte
}

// At most one result per starter and target, even across upgrades and projects.
// Changing any compiler input invalidates the entire result. Version includes
// the CLI revision. The kit digests cover the proof plan and its dependencies.
func (b BuildInputs) cache(mode string, guest []byte) (*buildCache, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	fmt.Fprintf(h, "hum-build-v1\x00%s\x00%s\x00%s/%s\x00%s\x00%t\x00%s\x00", cwd, b.Version, runtime.GOOS, runtime.GOARCH, mode, b.Optimize, LibraryDigest)
	h.Write(b.Source[:])
	switch mode {
	case "--vm":
		_, image := kernel()
		fmt.Fprint(h, diskDigest, image.sum, vfkit.sum)
		h.Write(guest)
	case "--mac", "--mac-native":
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
	c := &buildCache{slot: mode[2:], native: mode == "--mac-native"}
	if b.Optimize {
		c.slot += "-counter"
	} else {
		c.slot += "-inbox"
	}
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
	before, err := dir.Lstat(name)
	if err != nil {
		return nil, 0, err
	}
	if !before.Mode().IsRegular() {
		return nil, 0, errIntegrity
	}
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil || !os.SameFile(before, st) || st.Mode() != 0600 || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
		f.Close()
		return nil, 0, errIntegrity
	}
	return f, st.Size(), nil
}

// One atomic record: input ID || exact executable bytes || HMAC(ID || bytes).
// The VM descriptor starts after a disk envelope. Neither copy that header nor
// advance the caller's position: preview inherits the very same descriptor.
func (c *buildCache) save(program *os.File, size int64) error {
	start, err := program.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	name := ".writing-" + rand.Text()
	f, err := c.dir.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer c.dir.Remove(name)
	mac := hmac.New(sha256.New, c.key[:])
	w := io.MultiWriter(f, mac)
	if _, err = w.Write(c.id[:]); err == nil {
		_, err = io.CopyN(w, io.NewSectionReader(program, start, size), size)
	}
	if err == nil {
		_, err = f.Write(mac.Sum(nil))
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return c.dir.Rename(name, c.slot)
}

func (c *buildCache) restore(work string) (*os.File, int64, error) {
	f, n, err := privateFile(c.dir, c.slot)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	size := n - 2*sha256.Size
	if size <= 0 || size > resultSize {
		return nil, 0, errIntegrity
	}
	var id, tag [sha256.Size]byte
	if _, err := io.ReadFull(f, id[:]); err != nil {
		return nil, 0, err
	}
	if id != c.id {
		return nil, 0, fs.ErrNotExist
	}
	// Authenticate the bytes being copied, not a path we would reopen later.
	// No cache file is ever mapped, made executable or passed to a worker.
	out, err := os.CreateTemp(work, "image-")
	if err != nil {
		return nil, 0, err
	}
	path := out.Name()
	defer func() {
		if path != "" {
			os.Remove(path)
		}
	}()
	mac := hmac.New(sha256.New, c.key[:])
	mac.Write(c.id[:])
	_, err = io.CopyN(io.MultiWriter(out, mac), f, size)
	if err = errors.Join(err, out.Close()); err != nil {
		return nil, 0, err
	}
	if _, err := io.ReadFull(f, tag[:]); err != nil || !hmac.Equal(mac.Sum(nil), tag[:]) {
		return nil, 0, errIntegrity
	}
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
