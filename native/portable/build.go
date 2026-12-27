package main

import (
	"archive/tar"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// The build runs project rules. Treat even its tar headers as untrusted data,
// not as filesystem instructions. The caller publishes this private stage only
// after both the build and extraction processes have succeeded.
func unpackBuild(args []string, input io.Reader) error {
	bad := errors.New("expected only the requested executables and Rattle notices in the build archive")
	if len(args) < 2 {
		return bad
	}
	const notices = "rattle-licenses.tar.gz"
	expected := map[string]bool{notices: true}
	for _, pkg := range args[1:] {
		if !fs.ValidPath(pkg) || pkg == "." || strings.Contains(pkg, `\`) {
			return bad
		}
		expected[pkg+"/"+filepath.Base(pkg)] = true
	}
	dir, err := os.OpenRoot(args[0])
	if err != nil {
		return err
	}
	defer dir.Close()
	// Limit both the stream (including metadata) and expanded sparse files.
	const limit = 512 << 20
	stream := &io.LimitedReader{R: input, N: limit + 1}
	r := tar.NewReader(stream)
	var size int64
	for {
		h, err := r.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if !expected[h.Name] || h.Typeflag != tar.TypeReg || h.Size <= 0 || h.Size > limit-size {
			return bad
		}
		size += h.Size
		delete(expected, h.Name)
		mode := fs.FileMode(0755)
		if h.Name == notices {
			mode = 0644
		}
		if err := dir.MkdirAll(filepath.Dir(h.Name), 0755); err != nil {
			return err
		}
		file, err := dir.OpenFile(h.Name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return err
		}
		_, err = io.CopyN(file, r, h.Size)
		if err := errors.Join(err, file.Close()); err != nil {
			return err
		}
	}
	if _, err = io.Copy(io.Discard, stream); err != nil {
		return err
	}
	if stream.N <= 0 || len(expected) != 0 {
		return bad
	}
	return nil
}
