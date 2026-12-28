package main

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"

	"hum/toolchain/internal/proof"
)

var invalidTar = errors.New("invalid compiler archive")

// archive/tar accepts both a single end block and no end blocks at all.
// Count exactly what it consumes, including seeks over deferred inputs.
type counted struct {
	r io.ReadSeeker
	n int64
}

func (c *counted) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func (c *counted) Seek(offset int64, whence int) (int64, error) {
	n, err := c.r.Seek(offset, whence)
	if err == nil {
		c.n = n
	}
	return n, err
}

// In the pinned plan the theorem stages need the ~1 GiB of contracts,
// while only the verdict needs the ~1.9 GiB of library theorems. The guest
// root is RAM-backed. Index the latter on the immutable disk, not in RAM.
type extent struct {
	dest         string
	offset, size int64
}

type proofFiles struct {
	contracts []string
	verdict   []extent
}

func (p *proofFiles) forVerdict(disk io.ReaderAt) error {
	for _, name := range p.contracts {
		if err := os.Remove(name); err != nil {
			return err
		}
	}
	for _, e := range p.verdict {
		f, err := os.OpenFile(e.dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0444)
		if err != nil {
			return err
		}
		_, err = io.CopyN(f, io.NewSectionReader(disk, e.offset, e.size), e.size)
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
	}
	return nil
}

func unpack(root string, disk io.ReadSeeker, kit *proofFiles) error {
	source := kit == nil
	r := &counted{r: disk}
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
		if (!dir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || !proof.Allowed(name, dir, source) || h.Size < 0 || (dir && h.Size != 0) {
			return invalidTar
		}
		for key := range h.PAXRecords {
			if strings.HasPrefix(key, "GNU.sparse.") {
				return invalidTar
			}
		}
		if source && (entries >= 512 || h.Size > 8<<20-total) || name == "plan.json" && h.Size > proof.MaxPlan {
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
		if kit != nil {
			switch path.Ext(name) {
			case ".contracts":
				kit.contracts = append(kit.contracts, dest)
			case ".theorem", ".typing":
				kit.verdict = append(kit.verdict, extent{dest, r.n, h.Size})
				continue
			}
		}
		mode := fs.FileMode(0444)
		if name == proof.Compiler {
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
