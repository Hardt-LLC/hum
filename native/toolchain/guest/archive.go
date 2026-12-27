package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
)

const (
	binDir   = "bazel-out/k8-fastbuild/bin"
	compiler = binDir + "/external/rattle+/rattle"
	appOut   = binDir + "/app"
	maxPlan  = 1 << 20
)

var invalidTar = errors.New("invalid compiler archive")

// Count bytes *consumed* by archive/tar, not bytes prefetched from a disk.
// Its reader accepts both a single end block and no end blocks at all.
type counted struct {
	r io.Reader
	n int64
}

func (c *counted) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

var kitTrees = [...]string{"external", binDir + "/external", binDir + "/lib/hum", "lib/hum", "licenses"}

func allowedEntry(name string, dir, source bool) bool {
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	under := func(tree string) bool {
		return strings.HasPrefix(name, tree+"/") || (dir && (name == tree || strings.HasPrefix(tree, name+"/")))
	}
	if source {
		return under("app/src") || (!dir && name == "hum.o3")
	}
	if !dir && (name == "plan.json" || name == "library.sha256") {
		return true
	}
	for _, tree := range kitTrees {
		if under(tree) {
			return true
		}
	}
	return false
}

func unpack(root string, disk io.Reader, source bool) error {
	r := &counted{r: bufio.NewReaderSize(disk, 256<<10)}
	t := tar.NewReader(r)
	buf := make([]byte, 64<<10)
	var total int64
	for entries := 0; ; entries++ {
		before := r.n
		h, err := t.Next()
		if err == io.EOF {
			if r.n-before != (-before&511)+1024 {
				return invalidTar
			}
			break
		}
		if err != nil {
			return err
		}
		dir := h.Typeflag == tar.TypeDir
		name := h.Name
		if dir {
			name = strings.TrimSuffix(name, "/")
		}
		if (!dir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || !allowedEntry(name, dir, source) || h.Size < 0 || (dir && h.Size != 0) {
			return invalidTar
		}
		for key := range h.PAXRecords {
			if strings.HasPrefix(key, "GNU.sparse.") {
				return invalidTar
			}
		}
		if source && (entries >= 512 || h.Size > 8<<20-total) || name == "plan.json" && h.Size > maxPlan {
			return invalidTar
		}
		total += h.Size
		dest := path.Join(root, name)
		if dir {
			if err := os.MkdirAll(dest, 0755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(path.Dir(dest), 0755); err != nil {
			return err
		}
		mode := fs.FileMode(0444)
		if name == compiler {
			mode = 0555
		}
		f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if err != nil {
			return err
		}
		// Hide ReadFrom so io.CopyBuffer actually reuses the buffer across files.
		_, copyErr := io.CopyBuffer(struct{ io.Writer }{f}, t, buf)
		closeErr := f.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	for {
		n, err := r.Read(buf)
		if len(bytes.Trim(buf[:n], "\x00")) != 0 {
			return invalidTar
		}
		if err == io.EOF && r.n%512 == 0 {
			return nil
		}
		if err != nil {
			return invalidTar
		}
	}
}
