package main

import (
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

// Linux unpacks newc directly. PID 1 also needs /dev/null before mounting
// devtmpfs if the kernel could not attach all three standard descriptors.
func guestInitrd(stage, arch string) string {
	path := filepath.Join(stage, "guest-"+arch+".gz")
	bin := must(filepath.Abs(filepath.Join(stage, "guest-"+arch)))
	cmd := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", bin, "./guest")
	cmd.Dir, cmd.Stderr = "native/toolchain", os.Stderr
	cmd.Env = append(buildEnv(), "GOOS=linux", "GOARCH="+arch, "GOPROXY=off")
	check(cmd.Run())
	init := must(os.Open(bin))
	defer init.Close()
	file := must(os.Create(path))
	defer file.Close()
	w := gzip.NewWriter(file)
	pad := func(n int64) { _, err := w.Write(make([]byte, -n&3)); check(err) }
	header := func(name string, ino, mode, major, minor int, size int64) {
		n := len(name) + 1
		_, err := fmt.Fprintf(w, "070701%08x%08x%08x%08x%08x%08x%08x%08x%08x%08x%08x%08x%08x%s\x00",
			ino, mode, 0, 0, 1, 0, size, 0, 0, major, minor, n, 0, name)
		check(err)
		pad(int64(110 + n))
	}
	header("dev", 1, 0040755, 0, 0, 0)
	header("dev/console", 2, 0020600, 5, 1, 0)
	header("dev/null", 3, 0020666, 1, 3, 0)
	size := must(init.Stat()).Size()
	header("init", 4, 0100755, 0, 0, size)
	_, err := io.CopyN(w, init, size)
	check(err)
	pad(size)
	header("TRAILER!!!", 0, 0, 0, 0, 0)
	check(w.Close())
	check(file.Close())
	return path
}
