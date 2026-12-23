package exclusive

import "golang.org/x/sys/unix"

func Rename(dir int, old, name string) error {
	return unix.RenameatxNp(dir, old, dir, name, unix.RENAME_EXCL)
}
