package main

import (
	"errors"
	"io/fs"
	"maps"
	"os"
	"strings"
	"time"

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

func watchStamp(path string) (inputStamp, error) {
	var info unix.Stat_t
	if err := unix.Lstat(path, &info); err != nil {
		return inputStamp{}, err
	}
	return inputStamp{uint64(info.Dev), uint64(info.Ino), info.Ctim, uint32(info.Mode), info.Size}, nil
}

func watchSources(name string) func(bool) ([32]byte, bool, error) {
	previous, next := map[string]inputStamp{}, map[string]inputStamp{}
	var app []string
	var walkAt time.Time
	appUnchanged := func() bool {
		for _, path := range app {
			if stamp, err := watchStamp(path); err != nil || stamp != previous[path] {
				return false
			}
		}
		return true
	}
	var last [32]byte
	var lastErr error
	// Only the watcher uses the maps. Preflight always takes the independent
	// full path, including when concurrent with an idle scan.
	return func(full bool) ([32]byte, bool, error) {
		if full {
			id, err := checkedSnapshot(name, "")
			return id.all, false, err
		}
		// Between project walks, check only the editable files and their
		// parent directories (including adds, deletes and atomic saves).
		if time.Now().Before(walkAt) && appUnchanged() {
			return last, false, lastErr
		}
		walkAt = time.Time{}
		app = app[:0]
		root, err := os.OpenRoot(".")
		if err != nil {
			return [32]byte{}, false, err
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
			stamp, err := watchStamp(path)
			if err != nil {
				return err
			}
			next[path] = stamp
			if path == "." || path == "app" || strings.HasPrefix(path, "app/") {
				app = append(app, path)
			}
			return nil
		})
		if err != nil {
			return [32]byte{}, false, err
		}
		touched := !maps.Equal(previous, next)
		if touched {
			id, err := checkedSnapshot(name, "")
			previous, next = next, previous
			last, lastErr = id.all, err
		} else {
			// Only skip walks while idle. A change always gets a second
			// whole-project scan before the watcher starts the next build.
			walkAt = time.Now().Add(500 * time.Millisecond)
		}
		return last, touched, lastErr
	}
}
