//go:build cgo

package sqlite

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

func owned(info os.FileInfo) bool { return info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) }
func regular(info os.FileInfo) bool {
	return info.Mode().IsRegular() && owned(info) && info.Sys().(*syscall.Stat_t).Nlink == 1
}

func nativeHeader(header *[100]byte) bool {
	return bytes.Equal(header[:16], []byte(sqliteHeader)) && header[18] == 1 && header[19] == 1 && binary.BigEndian.Uint32(header[68:]) == applicationID
}

// The bind mount and its contents belong to the caller. A private directory
// excludes other writers from racing our path checks; the trusted application
// and operator must not replace database files while a handle is open.
func inspect(dir, path string) (os.FileInfo, error) {
	d, err := os.Lstat(dir)
	if err != nil || !d.IsDir() || !owned(d) || d.Mode().Perm()&0077 != 0 {
		return nil, invalid
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, err = os.Lstat(path + suffix); !errors.Is(err, os.ErrNotExist) {
			return nil, invalid
		}
	}
	j, jerr := os.Lstat(path + "-journal")
	if jerr != nil && !errors.Is(jerr, os.ErrNotExist) || jerr == nil && !regular(j) {
		return nil, invalid
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) && j == nil {
		return nil, nil
	}
	if err != nil || !regular(info) || info.Size() < 100 {
		return nil, invalid
	}
	// Check the format before SQLite sees this path: even read-only SQLite
	// handles may create WAL sidecars, and opening a foreign hot journal for
	// recovery must not change a database which does not belong to Hum.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !regular(actual) || !os.SameFile(info, actual) {
		return nil, invalid
	}
	var header [100]byte
	if _, err = io.ReadFull(f, header[:]); err != nil || !nativeHeader(&header) {
		return nil, invalid
	}
	return actual, nil
}

func initialize(dir, path string, steps []migration, cancel cancelFlag) error {
	stage, err := os.MkdirTemp(dir, ".hum-init-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	tmp := filepath.Join(stage, "db")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	db, err := openDriver(tmp, false, cancel)
	if err != nil {
		return err
	}
	err = db.apply(steps, true)
	db.close()
	if err != nil {
		return err
	}
	// Publish the complete database only. Never replace an existing name.
	if err = publish(tmp, path); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
func storage(dir, mode string, steps []migration, cancel cancelFlag) (*database, int, error) {
	path := filepath.Join(dir, "app.sqlite")
	entry, err := inspect(dir, path)
	if err != nil {
		return nil, 0, err
	}
	status := mode == "status"
	if entry == nil {
		if status {
			return nil, 0, nil
		}
		if err = initialize(dir, path, steps, cancel); err != nil {
			return nil, 0, err
		}
		if mode == "migrate" {
			return nil, len(steps), nil
		}
		entry, err = inspect(dir, path)
		if err != nil || entry == nil {
			return nil, 0, invalid
		}
	}
	db, err := openDriver(path, status, cancel)
	if err != nil {
		return nil, 0, err
	}
	// No raw fds for this DB after SQLite starts taking POSIX locks.
	info, err := os.Lstat(path)
	if err != nil || !regular(info) || !os.SameFile(entry, info) {
		db.close()
		return nil, 0, invalid
	}
	if status {
		defer db.close()
		if err = db.exec("BEGIN"); err != nil {
			return nil, 0, err
		}
		count, err := db.history(steps)
		return nil, count, err
	}
	if err = db.apply(steps, false); err != nil {
		db.close()
		return nil, 0, err
	}
	if mode == "migrate" {
		db.close()
		return nil, len(steps), nil
	}
	return db, len(steps), nil
}
