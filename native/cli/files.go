package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Anchor each component before descending. Root confines subsequent opens even if
// the parent is renamed. A symlink, including one to another local directory,
// is not a directory supplied by the caller.
func childDir(parent *os.Root, name string, create bool) (*os.Root, error) {
	if create {
		if err := parent.Mkdir(name, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
	}
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, fmt.Errorf("expected a directory, not a link: %s", name)
	}
	r, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := r.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		r.Close()
		return nil, fmt.Errorf("directory changed: %s", name)
	}
	return r, nil
}

func physicalDir(name string) (*os.Root, error) {
	if !filepath.IsAbs(name) || filepath.Clean(name) != name {
		return nil, fmt.Errorf("expected a clean absolute directory: %s", name)
	}
	r, err := os.OpenRoot("/")
	if err != nil {
		return nil, err
	}
	for part := range strings.SplitSeq(strings.TrimPrefix(name, "/"), "/") {
		if part == "" {
			continue
		}
		next, err := childDir(r, part, false)
		r.Close()
		if err != nil {
			return nil, err
		}
		r = next
	}
	return r, nil
}

func regular(parent *os.Root, name string) (*os.File, error) {
	// Root resolves in-root symlinks itself. Reject a linked leaf and bind
	// the opened descriptor to the regular inode we actually inspected.
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, fmt.Errorf("expected a regular file: %s", name)
	}
	f, err := parent.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !os.SameFile(before, st) {
		f.Close()
		return nil, fmt.Errorf("file changed: %s", name)
	}
	return f, nil
}

// Both local Bazel and the VM provide checked, already-open build outputs.
func publishOutput(f io.Reader, size int64, output string, mode fs.FileMode, pin string, beforePublish func() error) (err error) {
	r, err := os.OpenRoot(".")
	if err != nil {
		return err
	}
	for dir := range strings.SplitSeq(".hum/bin/"+filepath.Dir(output), "/") {
		if dir == "." {
			continue
		}
		next, err := childDir(r, dir, true)
		r.Close()
		if err != nil {
			return err
		}
		r = next
	}
	defer r.Close()
	base := filepath.Base(output)
	if old, err := r.Lstat(base); err == nil && !old.Mode().IsRegular() {
		return fmt.Errorf("refusing to replace non-regular output: %s", base)
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	name := ".app-" + rand.Text()
	out, err := r.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(name)
	n, err := io.Copy(out, f)
	if err == nil && n != size {
		err = errors.New("build output changed while copying")
	}
	if err == nil {
		err = out.Chmod(mode)
	}
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	// Link the candidate, never the shared published name. A simultaneous
	// hum build may replace app immediately after our rename.
	if pin != "" {
		if err := r.Link(name, pin); err != nil {
			return err
		}
		defer func() {
			if err != nil {
				err = errors.Join(err, r.Remove(pin))
			}
		}()
	}
	if beforePublish != nil {
		if err := beforePublish(); err != nil {
			return err
		}
	}
	return r.Rename(name, base)
}

func physicalCWD() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(cwd)
}
