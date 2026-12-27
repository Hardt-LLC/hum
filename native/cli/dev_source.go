package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// Stat only (including change time and inode). Never read source, key or
// database contents into the watcher. Directory stamps cover rename-away/back
// while a check was running; link entries also record their resolved file.
// Only the generated project's build roots are walked, not .hum or Bazel output.
type devStamp struct {
	device, inode uint64
	changed       unix.Timespec
	size          int64
	mode          uint32
}

type devSnapshot map[string]devStamp

// Poll independently of the build, including while Bazel is waiting on its
// workspace lock. Only one revision runs at a time: cancel and join before
// taking the next debounced snapshot. The publication guard checks once more
// after copying the executable rather than relying on the last poll.
func watchDevCheck(parent context.Context, project string, revision devSnapshot, check func(context.Context, func() error) error) error {
	ctx, cancel := context.WithCancelCause(parent)
	validate := func(files devSnapshot) error {
		if err := context.Cause(ctx); err != nil {
			return err
		}
		if err := files.scan(project); err != nil {
			return errors.Join(errDevChanged, err)
		}
		if !maps.Equal(files, revision) {
			return errDevChanged
		}
		return context.Cause(ctx)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(devPoll)
		defer ticker.Stop()
		files := devSnapshot{}
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := validate(files); err != nil {
					cancel(err)
					return
				}
			}
		}
	}()
	err := check(ctx, func() error { return validate(devSnapshot{}) })
	close(stop)
	<-done
	cause := context.Cause(ctx)
	cancel(nil)
	if cause != nil {
		return cause
	}
	return err
}
func devFileStamp(s *unix.Stat_t) devStamp {
	return devStamp{uint64(s.Dev), uint64(s.Ino), s.Ctim, s.Size, uint32(s.Mode)}
}

var devWorkspaceInputs = [...]string{".bazelrc", ".bazelversion", ".bazelignore", "MODULE.bazel", "BUILD.bazel", "BUILD", "hum-packages.lock", "hum_packages"}

func (files devSnapshot) scan(project string) error {
	clear(files)
	keys, db := os.Getenv("HUM_NATIVE_KEYS"), os.Getenv("HUM_NATIVE_SQLITE")
	stat := func(path string) error {
		var st unix.Stat_t
		if err := unix.Lstat(path, &st); err != nil {
			return err
		}
		files[path] = devFileStamp(&st)
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG, unix.S_IFDIR:
			return nil
		case unix.S_IFLNK:
		default:
			return fmt.Errorf("not a regular watch input: %s", path)
		}
		target, err := filepath.EvalSymlinks(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(project, target)
		if err != nil || !filepath.IsLocal(rel) {
			return fmt.Errorf("watch input links outside the project: %s", path)
		}
		if target == keys || db != "" && (target == db || strings.HasPrefix(target, db+string(os.PathSeparator))) {
			return fmt.Errorf("watch input links to native runtime data: %s", path)
		}
		if err := unix.Stat(target, &st); err != nil {
			return err
		}
		if st.Mode&unix.S_IFMT != unix.S_IFREG {
			return fmt.Errorf("watch input must link to a regular file: %s", path)
		}
		files[path+"\x00"] = devFileStamp(&st)
		return nil
	}
	for _, name := range devWorkspaceInputs {
		if err := stat(filepath.Join(project, name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	for _, name := range []string{"app", "lib", "hum_packages"} {
		root := filepath.Join(project, name)
		err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if path == root && errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			if err != nil {
				return err
			}
			if entry.IsDir() && (entry.Name() == ".git" || entry.Name() == ".hum" || entry.Name() == "node_modules") {
				return fs.SkipDir
			}
			return stat(path)
		})
		if err != nil {
			return err
		}
	}
	return nil
}
