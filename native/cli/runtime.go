package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

func number(name, value string, max int) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > max || strconv.Itoa(n) != value {
		return 0, fmt.Errorf("%s must be a decimal integer from 1 to %d", name, max)
	}
	return n, nil
}

func privatePath(name string, dir bool) error {
	if name == "/" || !filepath.IsAbs(name) || filepath.Clean(name) != name {
		return errors.New("expected a clean absolute path")
	}
	parent, err := physicalDir(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer parent.Close()
	st, err := parent.Lstat(filepath.Base(name))
	if err != nil {
		return err
	}
	stat := st.Sys().(*syscall.Stat_t)
	if stat.Uid != uint32(os.Geteuid()) {
		return errors.New("path must be owned by the invoking user")
	}
	mode := stat.Mode & 07777
	if dir {
		if st.IsDir() && mode == 0700 {
			return nil
		}
		return errors.New("expected a private 0700 directory")
	}
	if !st.Mode().IsRegular() || stat.Nlink != 1 || (mode != 0400 && mode != 0600) || st.Size() < 1 || st.Size() > 16384 {
		return errors.New("expected a private 0400 or 0600 regular file, one link, 1..16384 bytes")
	}
	return nil
}
