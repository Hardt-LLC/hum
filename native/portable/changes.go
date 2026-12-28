package main

import (
	"errors"
	"io/fs"
	"maps"
	"os"

	"golang.org/x/sys/unix"
)

// Stat-only polling is a change hint, not a build identity. Do not unpack
// the starter archive or read source and library bytes on every idle tick.
// Ctime and inode catch same-size edits, restored mtimes and atomic replaces.
type inputStamp struct {
	dev, ino uint64
	change   unix.Timespec
	mode     uint32
	size     int64
}

func watchSources(name string) func(bool) ([32]byte, error) {
	previous, next := map[string]inputStamp{}, map[string]inputStamp{}
	var last [32]byte
	var lastErr error
	// Only the watcher uses the maps. Preflight always takes the independent
	// full path, including when concurrent with an idle scan.
	return func(full bool) ([32]byte, error) {
		if full {
			id, err := checkedSnapshot(name, "")
			return id.all, err
		}
		root, err := os.OpenRoot(".")
		if err != nil {
			return [32]byte{}, err
		}
		defer root.Close()
		clear(next)
		err = fs.WalkDir(root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() && (path == ".git" || path == ".github" || path == ".hum") {
				return fs.SkipDir
			}
			if len(next) >= 4096 {
				return errors.New("too many project entries to watch; keep generated files in .hum")
			}
			var info unix.Stat_t
			if err := unix.Lstat(path, &info); err != nil {
				return err
			}
			next[path] = inputStamp{uint64(info.Dev), uint64(info.Ino), info.Ctim, uint32(info.Mode), info.Size}
			return nil
		})
		if err != nil {
			return [32]byte{}, err
		}
		if !maps.Equal(previous, next) {
			id, err := checkedSnapshot(name, "")
			previous, next = next, previous
			last, lastErr = id.all, err
		}
		return last, lastErr
	}
}
