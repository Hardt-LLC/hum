package sqlite

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Both headers are 16 bytes. Tagging the SQLite image in place lets us validate
// exactly the bytes to publish without a second payload copy or opening a live
// database for journal recovery. A snapshot ends with SHA-256 of the untagged
// database. It detects damage, not malicious substitution; it is not encrypted.
const snapshotHeader = "Hum snapshot v1\x00"
const sqliteHeader = "SQLite format 3\x00"

func lockDirectory(dir string, how int) (*os.File, error) {
	f, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), how|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("SQLite directory busy or cannot be locked: %w", err)
	}
	return f, nil
}

// The private leaf protects file names. Also reject ancestors replaceable by
// another user: SQLite and the cross-platform no-replace rename use real paths.
// Sticky ancestors (such as /tmp) protect entries owned by root or our uid.
func snapshotDirectory(dir string) error {
	if !filepath.IsAbs(dir) || dir == "/" || filepath.Clean(dir) != dir {
		return errors.New("expected a clean absolute directory")
	}
	p := "/"
	for part := range strings.SplitSeq(dir[1:], "/") {
		p = filepath.Join(p, part)
		s, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if !s.IsDir() || (!owned(s) && s.Sys().(*syscall.Stat_t).Uid != 0) || (s.Mode().Perm()&0022 != 0 && s.Mode()&os.ModeSticky == 0) {
			return fmt.Errorf("unsafe SQLite directory component: %s", p)
		}
		if p == dir && (!owned(s) || s.Mode() != os.ModeDir|0700) {
			return fmt.Errorf("expected a caller-owned 0700 directory: %s", dir)
		}
	}
	return nil
}

func absent(path string) error {
	_, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("refusing existing path: %s", path)
}

func noSidecars(path string) error {
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if err := absent(path + suffix); err != nil {
			return err
		}
	}
	return nil
}

// Check at most two names, even if the operator supplied a large unrelated directory.
func onlyStage(dir *os.File, stage string) error {
	if _, err := dir.Seek(0, io.SeekStart); err != nil {
		return err
	}
	names, err := dir.Readdirnames(2)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if stage == "" && len(names) == 0 || len(names) == 1 && names[0] == stage {
		return nil
	}
	return errors.New("restore requires an empty HUM_NATIVE_SQLITE directory")
}

func snapshotInput(path string, backup bool) (*os.File, int64, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, 0, err
	}
	if !regular(info) || info.Mode() != 0600 && (backup || info.Mode() != 0400) {
		return nil, 0, errors.New("expected a private, caller-owned, single-link regular input")
	}
	mode := os.O_RDONLY
	if backup {
		mode = os.O_RDWR
	}
	f, err := os.OpenFile(path, mode|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	if backup {
		// Refuse any SQLite reader or writer, including older native supervisors
		// that don't use the directory flock. The POSIX write lock covers the
		// entire file, including SQLite's lock bytes beyond EOF. Never open or
		// close a second fd for this inode while copying; SQLite sees only stage.
		lock := syscall.Flock_t{Type: syscall.F_WRLCK, Whence: io.SeekStart}
		if err = syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock); err != nil {
			f.Close()
			return nil, 0, fmt.Errorf("SQLite database busy or cannot be locked: %w", err)
		}
	}
	actual, err := f.Stat()
	if err != nil || !os.SameFile(actual, info) || !regular(actual) || actual.Mode() != info.Mode() {
		f.Close()
		return nil, 0, errors.New("snapshot input changed")
	}
	if err := noSidecars(path); err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, actual.Size(), nil
}

func checkImage(ctx context.Context, path string, steps []migration) error {
	info, err := inspect(filepath.Dir(path), path)
	if err != nil || info == nil {
		return errors.New("invalid native SQLite header or sidecars")
	}
	flag := makeFlag()
	if flag.p == nil {
		return errors.New("cannot allocate SQLite cancellation state")
	}
	defer flag.free()
	if ctx.Done() != nil {
		// SQLite may spend most of the restore inside one integrity_check step.
		// Join an in-flight callback before freeing its C progress-handler state.
		done := make(chan struct{})
		stop := context.AfterFunc(ctx, func() { flag.stop(); close(done) })
		defer func() {
			if !stop() {
				<-done
			}
		}()
	}
	flag.start(migrationTimeout)
	// Some SQLite builds skip CHECK constraints during integrity_check on a
	// read-only handle. Only open our unpublished private copy read/write;
	// the queries below never modify it or open the operator's source.
	db, err := openDriver(path, false, flag)
	if err != nil {
		return err
	}
	defer db.close()
	if _, err = db.history(steps); err != nil {
		return errors.New("SQLite migration history does not match this app")
	}
	// SQLite ignores trailing bytes that are not reachable pages. Use native
	// pragmas rather than table-valued functions shadowable by user tables.
	count, err := db.scalar("PRAGMA main.page_count")
	if err != nil {
		return err
	}
	size, err := db.scalar("PRAGMA main.page_size")
	pages, pagesOK := count.(int64)
	width, widthOK := size.(int64)
	// SQLite supports at most 2^32-2 pages of at most 65536 bytes.
	if err != nil || !pagesOK || !widthOK || pages*width != info.Size() {
		return errors.New("invalid SQLite page count or file size")
	}
	if ok, err := db.scalar("PRAGMA integrity_check(1)"); err != nil || ok != "ok" {
		return errors.New("SQLite integrity check failed")
	}
	return db.checkForeignKeys()
}

func (db *database) checkForeignKeys() error {
	s, err := db.prepare("PRAGMA foreign_key_check", nil)
	if err != nil {
		return err
	}
	defer s.close()
	if row, err := s.next(); row || err != nil {
		return errors.New("SQLite foreign key check failed")
	}
	return nil
}

// Cancellation is checked between reads, not just once a large file is copied.
type snapshotReader struct {
	ctx   context.Context
	input io.Reader
}

func (r snapshotReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.input.Read(p)
}

func copyImage(ctx context.Context, out *os.File, in io.Reader, size int64, backup bool, steps []migration) error {
	want := snapshotHeader
	if backup {
		want = sqliteHeader
	} else {
		size -= sha256.Size
	}
	var head [100]byte
	if size < int64(len(head)) {
		return errors.New("truncated snapshot input")
	}
	if _, err := io.ReadFull(in, head[:]); err != nil {
		return err
	}
	if string(head[:16]) != want {
		return errors.New("unexpected SQLite or snapshot format")
	}
	copy(head[:16], sqliteHeader)
	if !nativeHeader(&head) {
		return errors.New("not a native Hum rollback-journal database")
	}
	hash := sha256.New()
	w := io.MultiWriter(out, hash)
	if _, err := w.Write(head[:]); err != nil {
		return err
	}
	if _, err := io.CopyN(w, in, size-int64(len(head))); err != nil {
		return err
	}
	digest := hash.Sum(nil)
	if !backup {
		var stored [sha256.Size]byte
		if _, err := io.ReadFull(in, stored[:]); err != nil {
			return err
		}
		if !bytes.Equal(stored[:], digest) {
			return errors.New("snapshot checksum mismatch")
		}
	}
	var extra [1]byte
	n, err := in.Read(extra[:])
	if err != nil && err != io.EOF {
		return err
	}
	if n != 0 || err != io.EOF {
		return errors.New("snapshot input size changed")
	}
	if err := checkImage(ctx, out.Name(), steps); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return err
	}
	if backup {
		if _, err := out.WriteAt([]byte(snapshotHeader), 0); err != nil {
			return err
		}
		if _, err := out.Write(digest); err != nil {
			return err
		}
	}
	return out.Sync()
}

// Snapshot backs up an offline native database or restores it into an empty
// state directory. Both directory and file paths are absolute and physical.
// rawManifest is the checked app's --hum-migrate manifest JSON. A matching
// applied prefix is valid: neither operation applies pending migrations.
func Snapshot(cmd, dir, file string, rawManifest []byte) error {
	return SnapshotContext(context.Background(), cmd, dir, file, rawManifest)
}

// SnapshotContext is Snapshot with cancellation. Before publication, a canceled
// operation removes only its own staging file. Once the no-replace rename has
// succeeded it must finish syncing the directory, even on cancellation.
func SnapshotContext(ctx context.Context, cmd, dir, file string, rawManifest []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	backup := cmd == "backup"
	if !backup && cmd != "restore" {
		return errors.New("expected backup or restore")
	}
	if !filepath.IsAbs(file) || filepath.Clean(file) != file || file == "/" {
		return errors.New("expected a clean absolute snapshot file path")
	}
	if err := snapshotDirectory(dir); err != nil {
		return err
	}
	parent := filepath.Dir(file)
	if err := snapshotDirectory(parent); err != nil {
		return err
	}
	if strings.HasPrefix(file, dir+"/") || filepath.Base(file) == "app.sqlite" || strings.HasSuffix(file, "-journal") || strings.HasSuffix(file, "-wal") || strings.HasSuffix(file, "-shm") {
		return errors.New("keep the snapshot outside HUM_NATIVE_SQLITE and do not use a database or sidecar name")
	}
	rawManifest = bytes.TrimSuffix(rawManifest, []byte("\n"))
	if len(rawManifest) > maxBytes || !wellFormed(rawManifest) {
		return errors.New("invalid native migration manifest")
	}
	steps, err := manifest(rawManifest)
	if err != nil {
		return errors.New("invalid native migration manifest")
	}
	state, err := lockDirectory(dir, syscall.LOCK_EX)
	if err != nil {
		return err
	}
	defer state.Close()
	archive, err := lockDirectory(parent, syscall.LOCK_EX)
	if err != nil {
		return err
	}
	defer archive.Close()
	source, dest, target := filepath.Join(dir, "app.sqlite"), file, archive
	if !backup {
		source, dest, target = dest, source, state
		if err = onlyStage(state, ""); err != nil {
			return err
		}
	}
	if err = absent(dest); err != nil {
		return err
	}
	if err = noSidecars(dest); err != nil {
		return err
	}
	in, size, err := snapshotInput(source, backup)
	if err != nil {
		return err
	}
	defer in.Close()
	return publishImage(ctx, target, dest, in, size, backup, steps)
}

func publishImage(ctx context.Context, target *os.File, dest string, in io.Reader, size int64, backup bool, steps []migration) (err error) {
	stage, err := os.CreateTemp(filepath.Dir(dest), ".hum-snapshot-")
	if err != nil {
		return err
	}
	name := stage.Name()
	defer func() {
		if name != "" {
			err = errors.Join(err, os.Remove(name))
		}
	}()
	if err = stage.Chmod(0600); err == nil {
		err = copyImage(ctx, stage, snapshotReader{ctx, in}, size, backup, steps)
	}
	if err = errors.Join(err, stage.Close()); err != nil {
		return err
	}
	if !backup {
		if err = onlyStage(target, filepath.Base(name)); err != nil {
			return err
		}
	}
	if err = noSidecars(dest); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = publish(name, dest); err != nil {
		return err
	}
	name = "" // Publication committed; never remove or undo the published file.
	if err = target.Sync(); err != nil {
		return fmt.Errorf("published %s but could not confirm directory durability: %w", dest, err)
	}
	return nil
}
