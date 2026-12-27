package toolchain

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
)

var errIntegrity = errors.New("toolchain digest or size mismatch")

type symlink struct{ name, target string }
type extractor struct {
	root    *os.Root // new, private staging directory; never an existing install
	links   []symlink
	lastDir string
}

// Spool one compressed blob at a time. Authenticate the very same open file
// descriptor that gzip will read, before passing even its header to gzip.
func (x *extractor) layer(body io.Reader, d descriptor) error {
	f, err := x.root.OpenFile(".blob", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := x.root.Remove(".blob"); err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(body, d.Size+1))
	if err != nil {
		return err
	}
	if n != d.Size || fmt.Sprintf("sha256:%x", h.Sum(nil)) != d.Digest {
		return fmt.Errorf("%w: %s", errIntegrity, d.Digest)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	limited := &io.LimitedReader{R: gz, N: 5 << 30}
	if err := x.unpack(limited); err != nil {
		return err
	}
	// tar stops at the end marker, before gzip validates the stream trailer.
	if _, err := io.Copy(io.Discard, limited); err != nil {
		return err
	}
	if limited.N == 0 {
		return errors.New("oversized toolchain layer")
	}
	return nil
}

func destination(n string) string {
	for _, tree := range []string{"rattle", "licenses"} {
		prefix := "opt/" + tree
		if n == prefix || strings.HasPrefix(n, prefix+"/") {
			return n[4:]
		}
	}
	if n == "usr/local/bin/bazel" {
		return "bin/bazel"
	}
	return ""
}

func (x *extractor) unpack(r io.Reader) error {
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		n := strings.TrimPrefix(h.Name, "./")
		if h.Typeflag == tar.TypeDir {
			n = strings.TrimSuffix(n, "/")
			if n == "" && h.Name == "./" {
				continue
			}
		}
		if !fs.ValidPath(n) || strings.Contains(n, `\`) {
			return fmt.Errorf("unsafe archive path %q", h.Name)
		}
		dst := destination(n)
		if dst == "" {
			continue
		}
		if strings.HasPrefix(path.Base(dst), ".wh.") {
			return fmt.Errorf("unexpected image whiteout %q", n)
		}
		dir := path.Dir(dst)
		if h.Typeflag == tar.TypeDir {
			dir = dst
		}
		if dir != x.lastDir {
			if err := x.root.MkdirAll(dir, 0700); err != nil {
				return err
			}
			x.lastDir = dir
		}
		switch h.Typeflag {
		case tar.TypeDir:
		case tar.TypeReg:
			mode := fs.FileMode(0600)
			if h.Mode&0111 != 0 {
				mode = 0700
			}
			f, err := x.root.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
			if err != nil {
				return err
			}
			_, err = io.Copy(f, tr)
			cerr := f.Close()
			if err != nil {
				return err
			}
			if cerr != nil {
				return cerr
			}
		case tar.TypeSymlink:
			target := h.Linkname
			if target == "" || path.IsAbs(target) || strings.Contains(target, `\`) || destination(path.Join(path.Dir(n), target)) == "" {
				return fmt.Errorf("unsafe symlink %q -> %q", n, target)
			}
			x.links = append(x.links, symlink{dst, target})
		default:
			return fmt.Errorf("unsupported archive member type %d at %q", h.Typeflag, n)
		}
	}
}

// No archive operation may follow a symlink from another member or layer.
// Install links last, rejecting conflicts with implicit directories. All link
// targets in the pinned image exist. Stat through Root also checks the actual
// resolution of chained relative links, not just the lexical target.
func (x *extractor) finishLinks() error {
	for _, l := range x.links {
		if err := x.root.Symlink(l.target, l.name); err != nil {
			return err
		}
	}
	for _, l := range x.links {
		if _, err := x.root.Stat(l.name); err != nil {
			return err
		}
	}
	return nil
}
