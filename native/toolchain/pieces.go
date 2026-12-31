package toolchain

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
)

// One exact proof per starter, separate from the fragments Rattle can
// reconsider across edits. A larger proof still works without being cached.
const maxTheoremSize = 64 << 20

func (c *buildCache) restoreTheorem(build string) (bool, error) {
	path, _, err := c.materialize(c.theorem, build, maxTheoremSize)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			fmt.Fprintln(os.Stderr, "Ignored an invalid cached application theorem; checking from source.")
		}
		return false, nil
	}
	// Match the seal on a fresh macStage output. Only this private copy
	// is available to the verdict, never the shared cache file.
	if err := os.Chmod(path, 0400); err != nil {
		os.Remove(path)
		return false, err
	}
	if err := os.Rename(path, filepath.Join(build, "app.theorem")); err != nil {
		os.Remove(path)
		return false, err
	}
	fmt.Fprintln(os.Stderr, "Reused authenticated application theorem for identical sources.")
	return true, nil
}

func (c *buildCache) saveTheorem(build string) error {
	dir, err := os.OpenRoot(build)
	if err != nil {
		return err
	}
	defer dir.Close()
	f, st, err := ownedFile(dir, "app.theorem")
	if err != nil {
		return err
	}
	defer f.Close()
	if st.Mode() != 0400 || st.Size() == 0 {
		return errIntegrity
	}
	if st.Size() > maxTheoremSize {
		return nil
	}
	return c.store(c.theorem, f, st.Size())
}

// Rattle splits proof obligations into six rounds of 32 ordinary pieces.
// Within an edited piece, AnTT can also replay individual declaration groups
// after checking their scoped keys and every recorded read. Keep only those
// packs and their app modules, never a session's judgments or solver state.
const (
	pieceSlots    = 6 * 32
	maxPieceSize  = 1 << 20
	maxExtras     = 96
	maxExtraBytes = 48 << 20
)

type theoremPieces struct {
	cache  *buildCache
	dir    string
	extras []string
	before [pieceSlots + 1 + maxExtras]fs.FileInfo
}

// A module such as gathered can be split into sparse, name-derived numbers.
// Index a bounded set rather than guessing those numbers or enumerating the
// shared cache. The catalog and each (recipe, name, slot, bytes) are separately
// authenticated: a torn or concurrent update can cause misses, not relabeling.
func (p *theoremPieces) catalog() cacheEntry {
	return cacheEntry{slot: p.cache.slot + "-groups", id: p.cache.recipe}
}

func groupLimit(path string) int64 {
	name, pack := strings.CutPrefix(path, "records/")
	suffix := ".oantt"
	if pack {
		suffix = ".decls.oantt"
	}
	module, ok := strings.CutSuffix(name, suffix)
	if !ok {
		return 0
	}
	family, number, split := strings.Cut(module, ".piece'")
	if split {
		n, err := strconv.ParseUint(number, 10, 17)
		if err != nil || strconv.FormatUint(n, 10) != number {
			return 0
		}
	}
	switch family {
	case "Rattle-app-crate-gathered":
		return 8 << 20
	case "Rattle-app-crate-src":
		return 2 << 20
	case "Rattle-app-crate-needs":
		if pack {
			return 2 << 20
		}
	}
	return 0
}

func (p *theoremPieces) loadCatalog(work string) error {
	path, _, err := p.cache.materialize(p.catalog(), work, maxExtras*80)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	names := strings.Split(string(data), "\n")
	if len(names) > maxExtras {
		return errIntegrity
	}
	for i, name := range names {
		if groupLimit(name) == 0 || i > 0 && names[i-1] >= name {
			return errIntegrity
		}
	}
	p.extras = names
	return nil
}

// Read only the private stage after the compiler has exited. AnTT creates
// records/ lazily, with its process umask inside the private parent.
func (p *theoremPieces) collect(dir *os.Root) error {
	p.extras = p.extras[:0]
	remaining := int64(maxExtraBytes)
	add := func(root *os.Root, prefix string) error {
		files, err := fs.ReadDir(root.FS(), ".")
		if err != nil {
			return err
		}
		for _, f := range files {
			if len(p.extras) == maxExtras {
				break
			}
			name := prefix + f.Name()
			limit := groupLimit(name)
			if limit == 0 {
				continue
			}
			st, err := f.Info()
			if err != nil {
				return err
			}
			if !st.Mode().IsRegular() {
				return errIntegrity
			}
			if st.Size() > 0 && st.Size() <= min(remaining, limit) {
				p.extras = append(p.extras, name)
				remaining -= st.Size()
			}
		}
		return nil
	}
	if err := add(dir, ""); err != nil {
		return err
	}
	records, err := openDir(dir, "records", false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer records.Close()
	return add(records, "records/")
}

func (p *theoremPieces) piece(i int) (cacheEntry, string, int64) {
	if i > pieceSlots {
		index := i - pieceSlots - 1
		name := p.extras[index]
		entry := cacheEntry{
			slot: p.catalog().slot + "-" + strconv.Itoa(index),
			id:   sha256.Sum256(append(p.cache.recipe[:], name...)),
		}
		return entry, name, groupLimit(name)
	}
	const module = "Rattle-app-crate-needs"
	slot := p.cache.slot + "-proof-"
	if i == pieceSlots {
		return cacheEntry{slot: slot + "module", id: p.cache.recipe}, module + ".oantt", 8 << 20
	}
	n := strconv.Itoa(i)
	return cacheEntry{slot: slot + n, id: p.cache.recipe}, module + ".piece'" + n + ".oantt", maxPieceSize
}

// AnTT trusts an artifact's provenance. Authenticate the exact bytes and
// module slot under this project's compiler recipe before making them visible.
// AnTT itself checks the module's source and recorded reads on every edit.
func (p *theoremPieces) restore(ctx context.Context) error {
	var invalid atomic.Bool
	work := filepath.Dir(p.dir)
	if err := p.loadCatalog(work); err != nil && !errors.Is(err, fs.ErrNotExist) {
		invalid.Store(true)
	}
	if len(p.extras) != 0 {
		if err := os.Mkdir(filepath.Join(p.dir, "records"), 0700); err != nil {
			return err
		}
	}
	err := macBatch(ctx, pieceSlots+1+len(p.extras), func(_ context.Context, i int) error {
		entry, name, limit := p.piece(i)
		path, _, err := p.cache.materialize(entry, work, limit)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				invalid.Store(true)
			}
			return nil
		}
		dest := filepath.Join(p.dir, name)
		if err := os.Rename(path, dest); err != nil {
			os.Remove(path)
			return err
		}
		p.before[i], err = os.Lstat(dest)
		return err
	})
	if err != nil {
		return err
	}
	if invalid.Load() {
		fmt.Fprintln(os.Stderr, "Ignored invalid cached application proofs; Rattle will check them from source.")
	}
	count, packs := 0, 0
	for i, file := range p.before {
		if file != nil {
			if i > pieceSlots && strings.HasPrefix(p.extras[i-pieceSlots-1], "records/") {
				packs++
			} else {
				count++
			}
		}
	}
	if count+packs != 0 {
		fmt.Fprintf(os.Stderr, "Checking %d authenticated application proof pieces and %d declaration packs for reuse.\n", count, packs)
	}
	return nil
}

// Called only after a successful verdict and executable validation. The
// compiler replaces changed files atomically. File identity only avoids a
// redundant write; it never establishes whether a proof is valid.
func (p *theoremPieces) save(ctx context.Context) error {
	build, err := os.OpenRoot(filepath.Dir(p.dir))
	if err != nil {
		return err
	}
	defer build.Close()
	dir, err := openDir(build, filepath.Base(p.dir), true)
	if err != nil {
		return err
	}
	defer dir.Close()
	// The pinned verifier marks a directory that may contain work after
	// an internal fault. Never promote anything from such a directory.
	if _, err := dir.Lstat("fault"); !errors.Is(err, fs.ErrNotExist) {
		return errIntegrity
	}
	if err := p.collect(dir); err != nil {
		return err
	}
	err = macBatch(ctx, pieceSlots+1+len(p.extras), func(_ context.Context, i int) error {
		entry, name, limit := p.piece(i)
		// Scratch files inherit the compiler's umask inside a private dir.
		// The persistent copy is always a new 0600 authenticated record.
		f, st, err := ownedFile(dir, name)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		before := p.before[i]
		if st.Size() > 0 && st.Size() <= limit && (before == nil || !os.SameFile(before, st)) {
			err = p.cache.store(entry, f, st.Size())
		}
		return errors.Join(err, f.Close())
	})
	if err != nil || len(p.extras) == 0 {
		return err
	}
	names := strings.Join(p.extras, "\n")
	return p.cache.store(p.catalog(), strings.NewReader(names), int64(len(names)))
}
