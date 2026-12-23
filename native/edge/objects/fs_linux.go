package objects

// On Linux the group mode bits include the ACL mask: 0600/0700 gives
// no effective permissions to named ACL users or groups.
func privateACL(fd int) bool { return true }
