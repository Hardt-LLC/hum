//go:build !linux || !amd64

package toolchain

import "os"

func owned(os.FileInfo) bool                 { return false }
func publish(*os.Root, string, string) error { return supported() }
