package objects

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
	"hum/cli/exclusive"
)

// Validate with open directory descriptors, not a realpath check followed by
// an open of the original path. Pin the selected directory identity across requests.
type directory struct {
	path    string
	private bool
	info    os.FileInfo
}

func newDirectory(path string, private bool) (directory, error) {
	d := directory{path: path, private: private}
	f, err := d.open()
	if err != nil {
		return d, err
	}
	defer f.Close()
	d.info, err = f.Stat()
	if err == nil && private {
		err = recoverStages(f)
	}
	return d, err
}
func (d directory) open() (*os.File, error) {
	if !filepath.IsAbs(d.path) || d.path == "/" || filepath.Clean(d.path) != d.path {
		return nil, unavailable
	}
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW
	fd, err := unix.Open("/", flags, 0)
	if err != nil {
		return nil, unavailable
	}
	uid := uint32(os.Geteuid())
	var st unix.Stat_t
	for name := range strings.SplitSeq(d.path[1:], "/") {
		next, err := unix.Openat(fd, name, flags, 0)
		unix.Close(fd)
		if err != nil {
			return nil, unavailable
		}
		fd = next
		if unix.Fstat(fd, &st) != nil || (st.Uid != 0 && st.Uid != uid) || (st.Mode&0022 != 0 && st.Mode&unix.S_ISVTX == 0) {
			unix.Close(fd)
			return nil, unavailable
		}
	}
	if d.private && (st.Uid != uid || st.Mode&07777 != 0700 || !privateACL(fd)) {
		unix.Close(fd)
		return nil, unavailable
	}
	f := os.NewFile(uintptr(fd), d.path)
	if d.info != nil {
		now, err := f.Stat()
		if err != nil || !os.SameFile(now, d.info) {
			f.Close()
			return nil, unavailable
		}
	}
	return f, nil
}
func privateFile(fd int) (unix.Stat_t, bool) {
	var st unix.Stat_t
	ok := unix.Fstat(fd, &st) == nil && st.Mode&unix.S_IFMT == unix.S_IFREG && st.Mode&07777 == 0600 && st.Uid == uint32(os.Geteuid()) && st.Nlink == 1 && privateACL(fd)
	return st, ok
}

// Only sweep the reserved staging namespace while no writer can be active.
// The directory descriptor holds its lock through recovery or publication.
func recoverStages(dir *os.File) error {
	fd := int(dir.Fd())
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	for {
		names, err := dir.Readdirnames(128)
		for _, name := range names {
			if id, ok := strings.CutPrefix(name, ".hum-stage-"); ok && validID(id) {
				if err := unix.Unlinkat(fd, name, 0); err != nil {
					return err
				}
			}
		}
		if err == io.EOF {
			return dir.Sync()
		}
		if err != nil {
			return err
		}
	}
}

func stage(dir *os.File, anonymous bool) (*os.File, string, error) {
	d := int(dir.Fd())
	if !anonymous && unix.Flock(d, unix.LOCK_SH|unix.LOCK_NB) != nil {
		return nil, "", unavailable
	}
	name := ".hum-stage-" + newID()
	fd, err := unix.Openat(d, name, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, "", unavailable
	}
	if _, ok := privateFile(fd); !ok {
		unix.Close(fd)
		unix.Unlinkat(d, name, 0)
		return nil, "", unavailable
	}
	if anonymous {
		if unix.Unlinkat(d, name, 0) != nil {
			unix.Close(fd)
			return nil, "", unavailable
		}
		name = ""
	}
	return os.NewFile(uintptr(fd), "staged attachment"), name, nil
}
func discard(dir *os.File, name string) { _ = unix.Unlinkat(int(dir.Fd()), name, 0) }

// One immutable file contains the framing, UTF-8 display name and raw bytes.
// The independent size catches truncation on restart; names are never paths.
const magic = "HUM1"
const prefixBytes = len(magic) + 4 + 1

func writePrefix(f *os.File, name string) error {
	var p [prefixBytes + 255]byte
	copy(p[:], magic)
	p[prefixBytes-1] = byte(len(name))
	copy(p[prefixBytes:], name)
	_, err := f.Write(p[:prefixBytes+len(name)])
	return err
}
func publish(ctx context.Context, dir *os.File, temp, key string, f *os.File, size int64) error {
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(size))
	if _, err := f.WriteAt(n[:], int64(len(magic))); err != nil {
		return unavailable
	}
	if err := f.Sync(); err != nil {
		return unavailable
	}
	fd := int(dir.Fd())
	var st, entry unix.Stat_t
	opened, ok := privateFile(int(f.Fd()))
	if !ok || unix.Fstat(fd, &st) != nil || st.Uid != uint32(os.Geteuid()) || st.Mode&07777 != 0700 || !privateACL(fd) {
		return unavailable
	}
	if unix.Fstatat(fd, temp, &entry, unix.AT_SYMLINK_NOFOLLOW) != nil || entry.Dev != opened.Dev || entry.Ino != opened.Ino {
		return unavailable
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	err := exclusive.Rename(fd, temp, "hum-"+key)
	if errors.Is(err, unix.EEXIST) {
		return conflict
	}
	if err != nil {
		return unavailable
	}
	return dir.Sync()
}
func (d directory) get(key string) (object, error) {
	dir, err := d.open()
	if err != nil {
		return object{}, err
	}
	defer dir.Close()
	fd, err := unix.Openat(int(dir.Fd()), "hum-"+key, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) {
		return object{}, missing
	}
	if err != nil {
		return object{}, unavailable
	}
	f := os.NewFile(uintptr(fd), "stored attachment")
	st, ok := privateFile(fd)
	size := st.Size
	var p [prefixBytes]byte
	if !ok || size < int64(prefixBytes) || size > int64(maxPayload+prefixBytes+255) {
		f.Close()
		return object{}, missing
	}
	if _, err = io.ReadFull(f, p[:]); err != nil || string(p[:len(magic)]) != magic {
		f.Close()
		return object{}, missing
	}
	n := int64(binary.BigEndian.Uint32(p[len(magic):]))
	name := make([]byte, int(p[prefixBytes-1]))
	if n > maxPayload || size != int64(prefixBytes+len(name))+n {
		f.Close()
		return object{}, missing
	}
	if _, err = io.ReadFull(f, name); err != nil || !safeName(string(name)) {
		f.Close()
		return object{}, missing
	}
	return object{f, string(name), n}, nil
}
