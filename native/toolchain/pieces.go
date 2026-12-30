package toolchain

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
)

// Rattle's antt-facade splits large generated modules into numbered pieces.
// Keep the application's proof-obligation module and at most six sets of
// 32 pieces. Larger pieces, record packs and solver state stay private to
// one invocation. The limits affect reuse only, never what Rattle checks.
const (
	pieceSlots   = 6 * 32
	maxPieceSize = 1 << 20
)

type theoremPieces struct {
	cache  *buildCache
	dir    string
	before [pieceSlots + 1]fs.FileInfo
}

func (p *theoremPieces) piece(i int) (cacheEntry, string, int64) {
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
	err := macBatch(ctx, len(p.before), func(_ context.Context, i int) error {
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
	count := 0
	for _, file := range p.before {
		if file != nil {
			count++
		}
	}
	if count != 0 {
		fmt.Fprintf(os.Stderr, "Checking %d authenticated application proof pieces for reuse.\n", count)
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
	return macBatch(ctx, len(p.before), func(_ context.Context, i int) error {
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
}
