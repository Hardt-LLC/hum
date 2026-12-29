package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"syscall"
)

const upgradeStage = ".hum-upgrade"

var errUpgradeRecovery = errors.New("review the saved upgrade files")

type upgradeChange struct {
	path   string
	before string // empty only for additions
	data   []byte
}

// Open each directory once. Never treat an in-project directory symlink as
// permission to write to its target (os.Root alone would allow that).
type upgradeTree struct {
	dirs    map[string]*os.Root
	created []string
}

func (t *upgradeTree) dir(name string, create bool) (*os.Root, error) {
	if d := t.dirs[name]; d != nil {
		return d, nil
	}
	parent, err := t.dir(path.Dir(name), create)
	if err != nil {
		return nil, err
	}
	base := path.Base(name)
	d, err := childDir(parent, base, false)
	if create && errors.Is(err, fs.ErrNotExist) {
		if err := parent.Mkdir(base, 0755); err != nil {
			return nil, err
		}
		t.created = append(t.created, name)
		d, err = childDir(parent, base, false)
	}
	if err == nil {
		t.dirs[name] = d
	}
	return d, err
}

func (t *upgradeTree) close() {
	for name, dir := range t.dirs {
		if name != "." {
			dir.Close()
		}
	}
}

func upgradeDigest(dir *os.Root, name string) (string, fs.FileMode, error) {
	f, err := regular(dir, name)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", 0, err
	}
	// Never hash arbitrarily large user data or replace a shared inode.
	if info.Size() > 8<<20 || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Mode()&^fs.ModePerm != 0 {
		return "", 0, fs.ErrInvalid
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, info.Size()+1))
	if err != nil || n != info.Size() {
		return "", 0, fs.ErrInvalid
	}
	return fmt.Sprintf("%x", h.Sum(nil)), info.Mode().Perm(), nil
}

// Each parent has a private staging directory on its own filesystem. Move
// originals aside before publishing and use Link, not Rename, for new names:
// if an editor wins the race, never replace its save during apply or rollback.
func applyUpgrade(root *os.Root, changes []upgradeChange, verify func() error) (err error) {
	tree := upgradeTree{dirs: map[string]*os.Root{".": root}}
	defer tree.close()
	stages := make(map[*os.Root]bool)
	stage := func(dir *os.Root) error {
		if stages[dir] {
			return nil
		}
		if err := dir.Mkdir(upgradeStage, 0700); err != nil {
			return err
		}
		stages[dir] = true
		return nil
	}
	if err := stage(root); err != nil {
		return err
	}
	type replacement struct {
		dir              *os.Root
		name, old, next  string
		retired, written bool
	}
	work := make([]replacement, 0, len(changes))
	defer func() {
		failed := err != nil
		var cleanup error
		for i := len(work) - 1; i >= 0; i-- {
			w := work[i]
			if failed && w.written {
				// Check the actual displaced bytes, not the live name before a rename.
				if e := w.dir.Rename(w.name, w.next); e != nil {
					cleanup = errors.Join(cleanup, e)
					continue
				}
				sum, _, e := upgradeDigest(w.dir, w.next)
				if e != nil || sum != fmt.Sprintf("%x", sha256.Sum256(changes[i].data)) {
					cleanup = errors.Join(cleanup, errUpgradeRecovery, w.dir.Link(w.next, w.name))
					continue
				}
			}
			if w.retired {
				if failed {
					if e := w.dir.Link(w.old, w.name); e != nil {
						cleanup = errors.Join(cleanup, e)
						continue
					}
				}
				cleanup = errors.Join(cleanup, w.dir.Remove(w.old))
			}
			if !w.written || failed {
				cleanup = errors.Join(cleanup, w.dir.Remove(w.next))
			}
		}
		for dir := range stages {
			if dir != root {
				cleanup = errors.Join(cleanup, dir.Remove(upgradeStage))
			}
		}
		if failed {
			for i := len(tree.created) - 1; i >= 0; i-- {
				p := tree.created[i]
				cleanup = errors.Join(cleanup, tree.dirs[path.Dir(p)].Remove(path.Base(p)))
			}
		}
		if cleanup == nil {
			cleanup = root.Remove(upgradeStage)
		}
		if cleanup != nil {
			err = errors.Join(err, errUpgradeRecovery, cleanup)
		}
	}()

	// Prepare every new file before changing the first project file.
	for _, change := range changes {
		dir, err := tree.dir(path.Dir(change.path), change.before == "")
		if err != nil {
			return err
		}
		if err := stage(dir); err != nil {
			return err
		}
		base := path.Base(change.path)
		next := upgradeStage + "/new-" + base
		f, err := dir.OpenFile(next, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
		if err != nil {
			return err
		}
		work = append(work, replacement{dir: dir, name: base, old: upgradeStage + "/old-" + base, next: next})
		_, err = f.Write(change.data)
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
	}
	for i := range work {
		w := &work[i]
		if changes[i].before != "" {
			if err := w.dir.Rename(w.name, w.old); err != nil {
				return err
			}
			w.retired = true
			sum, mode, err := upgradeDigest(w.dir, w.old)
			if err != nil || sum != changes[i].before {
				return errors.New("framework file changed during upgrade")
			}
			f, err := regular(w.dir, w.next)
			if err != nil {
				return err
			}
			if err := errors.Join(f.Chmod(mode), f.Close()); err != nil {
				return err
			}
		}
		if err := w.dir.Link(w.next, w.name); err != nil {
			return err
		}
		w.written = true
		if err := w.dir.Remove(w.next); err != nil {
			return err
		}
	}
	if err := verify(); err != nil {
		return err
	}
	// An editor can still hold an open descriptor to a retired file.
	for i, w := range work {
		if w.retired {
			if sum, _, err := upgradeDigest(w.dir, w.old); err != nil || sum != changes[i].before {
				return errors.New("original changed during upgrade")
			}
		}
	}
	return nil
}
