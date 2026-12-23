package identity

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"syscall"

	"golang.org/x/crypto/argon2"
	"golang.org/x/sys/unix"
)

// Versioned, fixed-width records. Cost parameters are never read from disk.
const (
	invited   = "HI1:"
	enrolled  = "HP1:"
	saltSize  = 16
	hashSize  = 32
	maxRecord = len(enrolled) + saltSize + hashSize
)

var nativeName = regexp.MustCompile(`^[A-Za-z0-9_.@+\-]{1,128}$`)
var errDenied = errors.New("credentials were not accepted")

func randomToken() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func privateDirectory(path string) (*os.File, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, errors.New("identity directory must be an absolute, clean path")
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("cannot open identity directory")
	}
	f := os.NewFile(uintptr(fd), path)
	if info, err := f.Stat(); err == nil && info.Mode() == os.ModeDir|0700 && info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) {
		return f, nil
	}
	f.Close()
	return nil, errors.New("identity directory must be owned by the current user and have mode 0700")
}

// Reserve keeps revocation local to one session table. The short credential
// lock on the directory remains available to an offline invitation command.
func Reserve(directory string) (*os.File, error) {
	d, err := privateDirectory(directory)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	fd, err := unix.Openat(int(d.Fd()), ".gateway", unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), ".gateway")
	st, err := f.Stat()
	if err != nil || st.Mode() != 0600 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || st.Sys().(*syscall.Stat_t).Nlink != 1 || unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB) != nil {
		f.Close()
		return nil, errors.New("identity storage is unsafe or already in use")
	}
	return f, nil
}

func readRecord(dirfd int, name string) ([]byte, error) {
	fd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	stat := info.Sys().(*syscall.Stat_t)
	if info.Mode() != 0600 || stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 || info.Size() > int64(maxRecord) {
		return nil, errors.New("unsafe identity record")
	}
	b, err := io.ReadAll(io.LimitReader(f, int64(maxRecord)+1))
	if err != nil {
		return nil, err
	}
	if (len(b) == len(invited)+hashSize && bytes.HasPrefix(b, []byte(invited))) || (len(b) == maxRecord && bytes.HasPrefix(b, []byte(enrolled))) {
		return b, nil
	}
	return nil, errors.New("invalid identity record")
}

func saveRecord(dir *os.File, name string, b []byte) error {
	dirfd := int(dir.Fd())
	tmp := ".new-" + randomToken()
	fd, err := unix.Openat(dirfd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, 0600)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(dirfd, tmp, 0)
	f := os.NewFile(uintptr(fd), tmp)
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = unix.Renameat(dirfd, tmp, dirfd, name); err != nil {
		return err
	}
	return dir.Sync()
}

// One directory lock serializes invite rotation, enrollment and password changes
// across the offline command and gateway. No lockfile or user-supplied path.
func record(directory, user string, update func([]byte) ([]byte, error)) error {
	dir, err := privateDirectory(directory)
	if err != nil {
		return err
	}
	defer dir.Close()
	fd := int(dir.Fd())
	if err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	defer unix.Flock(fd, unix.LOCK_UN)
	sum := sha256.Sum256([]byte(user))
	name := hex.EncodeToString(sum[:]) + ".account"
	old, err := readRecord(fd, name)
	if err != nil {
		return err
	}
	next, err := update(old)
	if err != nil || next == nil {
		return err
	}
	return saveRecord(dir, name, next)
}

// Invite issues or rotates an invitation for an unenrolled account ID.
func Invite(directory, owner string) (string, error) {
	if !nativeName.MatchString(owner) {
		return "", errors.New("invalid account ID")
	}
	code := randomToken()
	err := record(directory, owner, func(old []byte) ([]byte, error) {
		if bytes.HasPrefix(old, []byte(enrolled)) {
			return nil, errors.New("account is already enrolled")
		}
		hash := sha256.Sum256([]byte(code))
		return append([]byte(invited), hash[:]...), nil
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

func passwordKey(password string, salt []byte) []byte {
	return argon2.IDKey([]byte(password), salt, 3, 64*1024, 2, hashSize)
}

func newPassword(password string) []byte {
	b := make([]byte, len(enrolled)+saltSize, maxRecord)
	copy(b, enrolled)
	salt := b[len(enrolled):]
	rand.Read(salt)
	return append(b, passwordKey(password, salt)...)
}

func checkPassword(rec []byte, password string) bool {
	// Missing and unenrolled accounts do the same expensive verification.
	var dummy [maxRecord]byte
	active := bytes.HasPrefix(rec, []byte(enrolled))
	if !active {
		rec = dummy[:]
	}
	end := len(enrolled) + saltSize
	return subtle.ConstantTimeCompare(passwordKey(password, rec[len(enrolled):end]), rec[end:]) == 1 && active
}
