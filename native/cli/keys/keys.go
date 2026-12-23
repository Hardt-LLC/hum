// Package keys owns the offline native credential format used by the CLI and edge.
package keys

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
	"hum/cli/exclusive"
)

type Entry struct{ User, Roles, Key string }

var (
	user    = regexp.MustCompile(`^[a-zA-Z0-9_.@+\-]{1,128}$`)
	role    = regexp.MustCompile(`^[a-zA-Z0-9_\-]{1,48}$`)
	secret  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	invalid = errors.New("invalid native account file")
)

func Valid(name, roles string) bool {
	if !user.MatchString(name) {
		return false
	}
	if roles == "-" {
		return true
	}
	parts := strings.Split(roles, ",")
	if len(parts) > 16 {
		return false
	}
	seen := make(map[string]bool)
	for _, name := range parts {
		if name == "-" || !role.MatchString(name) || seen[name] {
			return false
		}
		seen[name] = true
	}
	return true
}

// Private reads only single-link regular files inside a caller-owned private directory.
func Private(path string, limit int64) ([]byte, error) {
	if err := privateDir(path); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	s, err := f.Stat()
	if err != nil || !s.Mode().IsRegular() || s.Size() > limit || (s.Mode() != 0400 && s.Mode() != 0600) {
		return nil, invalid
	}
	stat := s.Sys().(*syscall.Stat_t)
	if stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 {
		return nil, invalid
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) != s.Size() {
		return nil, invalid
	}
	return data, nil
}

func privateDir(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\n\r,:\"") {
		return errors.New("expected a clean absolute path")
	}
	s, err := os.Lstat(filepath.Dir(path))
	if err != nil || s.Mode() != os.ModeDir|0700 || s.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("use an existing caller-owned 0700 directory")
	}
	return nil
}

func parse(raw []byte) ([]Entry, error) {
	if len(raw) == 0 || len(raw) > 16384 || raw[len(raw)-1] != '\n' {
		return nil, invalid
	}
	var entries []Entry
	seen := make(map[string]bool)
	for row := range strings.SplitSeq(string(raw[:len(raw)-1]), "\n") {
		name, rest, _ := strings.Cut(row, " ")
		roles, key, _ := strings.Cut(rest, " ")
		if len(entries) == 64 || !Valid(name, roles) || !secret.MatchString(key) || seen[key] {
			return nil, invalid
		}
		entries = append(entries, Entry{name, roles, key})
		seen[key] = true
	}
	return entries, nil
}

func Read(path string) ([]Entry, error) {
	raw, err := Private(path, 16384)
	if err != nil {
		return nil, err
	}
	return parse(raw)
}

// The initial credential identifies an account generation, not just a name.
// A rotation binds the replacement credential to the same generation before
// publishing it. A fresh add, even under a recycled name, has no such binding.
func fingerprint(e Entry) string {
	sum := sha256.Sum256([]byte("hum-account-v1\x00" + e.User + "\x00" + e.Key))
	return hex.EncodeToString(sum[:])
}

func Owner(path string, e Entry) (string, error) {
	id := fingerprint(e)
	data, err := Private(path+"."+id+".owner", 64)
	if errors.Is(err, os.ErrNotExist) {
		return id, nil
	}
	if err != nil || !secret.Match(data) {
		return "", invalid
	}
	return string(data), nil
}

func RotateOwner(path string, old, next Entry) error {
	owner, err := Owner(path, old)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path+"."+fingerprint(next)+".owner", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err = f.WriteString(owner); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Update uses the shell launcher's lock directory, so the two writers cannot
// race. Never remove a lock we did not create, even after an interrupted edit.
func Update(path string, change func([]Entry) ([]Entry, error)) error {
	if err := privateDir(path); err != nil {
		return err
	}
	lock := path + ".lock"
	if err := os.Mkdir(lock, 0700); err != nil {
		return errors.New("cannot acquire account file lock; inspect the .lock directory")
	}
	defer os.Remove(lock)
	raw, err := Private(path, 16384)
	fresh := errors.Is(err, os.ErrNotExist)
	var old []Entry
	if !fresh {
		if err != nil {
			return err
		}
		old, err = parse(raw)
		if err != nil {
			return err
		}
	}
	next, err := change(old)
	if err != nil {
		return err
	}
	var buf bytes.Buffer
	for _, entry := range next {
		buf.WriteString(entry.User + " " + entry.Roles + " " + entry.Key + "\n")
	}
	if _, err := parse(buf.Bytes()); err != nil {
		return err
	}
	tmp := filepath.Join(lock, "new")
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if _, err = f.Write(buf.Bytes()); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if fresh {
		if err := exclusive.Rename(unix.AT_FDCWD, tmp, path); err != nil {
			return err
		}
	} else {
		current, err := Private(path, 16384)
		if err != nil || !bytes.Equal(raw, current) {
			return errors.New("account file changed during edit")
		}
		if err := os.Rename(tmp, path); err != nil {
			return err
		}
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
