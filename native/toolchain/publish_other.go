//go:build !linux || !amd64

package toolchain

import "os"

func publish(*os.Root, string, string) error { return supported() }
