// Package exclusive publishes private files without replacing another writer.
package exclusive

import "golang.org/x/sys/unix"

func Rename(dir int, old, name string) error {
	return unix.Renameat2(dir, old, dir, name, unix.RENAME_NOREPLACE)
}
