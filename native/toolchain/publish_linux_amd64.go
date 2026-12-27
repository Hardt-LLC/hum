package toolchain

import (
	"os"
	"syscall"
	"unsafe"
)

func owned(s os.FileInfo) bool {
	st, ok := s.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Geteuid())
}

// The frozen syscall package does not name renameat2 on linux/amd64. Use the
// x86-64 syscall ABI directly; never emulate RENAME_NOREPLACE with stat/rename.
func publish(parent *os.Root, old, name string) error {
	const renameat2, noReplace = 316, 1
	dir, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	from, err := syscall.BytePtrFromString(old)
	if err != nil {
		return err
	}
	to, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(renameat2, dir.Fd(), uintptr(unsafe.Pointer(from)), dir.Fd(), uintptr(unsafe.Pointer(to)), noReplace, 0)
	if errno != 0 {
		return &os.LinkError{Op: "publish", Old: old, New: name, Err: errno}
	}
	return nil
}
