package objects

import (
	"unsafe"

	"golang.org/x/sys/unix"
)

// Darwin mode bits do not mask ACL grants. Ask the kernel about the open
// descriptor; any extended security data (or an unreadable ACL) fails closed.
func privateACL(fd int) bool {
	a := unix.Attrlist{Bitmapcount: unix.ATTR_BIT_MAP_COUNT, Commonattr: unix.ATTR_CMN_EXTENDED_SECURITY}
	var result struct {
		Size   uint32
		Offset int32
		Length uint32
	}
	_, _, err := unix.Syscall6(unix.SYS_FGETATTRLIST, uintptr(fd), uintptr(unsafe.Pointer(&a)), uintptr(unsafe.Pointer(&result)), unsafe.Sizeof(result), unix.FSOPT_REPORT_FULLSIZE, 0)
	return err == 0 && result.Size == uint32(unsafe.Sizeof(result)) && result.Length == 0
}
