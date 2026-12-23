package main

import (
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A physical, short path matters on both Linux and macOS (where /tmp is a link).
func privateDir(t *testing.T) string {
	t.Helper()
	base, err := filepath.EvalSymlinks("/tmp")
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, "hum-pg-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

func TestContainerDatabaseNames(t *testing.T) {
	if !validName("orders-prod", false) || !validName("billing user", false) {
		t.Fatal("container rejected a native startup name")
	}
	if validName("orders-prod", true) || validName("", false) || validName("bad\x00name", false) {
		t.Fatal("accepted an invalid database name")
	}
}

func TestPrivateSocket(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "db.sock")
	l, err := listenSocket(path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	fi, err := os.Lstat(path)
	if err != nil || fi.Mode() != os.ModeSocket|0600 {
		t.Fatalf("expected private socket: %v, %v", fi, err)
	}
	if other, err := listenSocket(path, true); err == nil {
		other.Close()
		t.Fatal("second listener displaced the first")
	}
	c, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("socket not removed on close")
	}
}

func TestSocketKeepsExistingEntries(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "db.sock")
	stale, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	if l, err := listenSocket(path, true); err == nil {
		l.Close()
		t.Fatal("adopted a stale socket in standalone mode")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal("stale socket was removed")
	}
	l, err := listenSocket(path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "replacement" {
		t.Fatalf("listener removed another entry: %q, %v", b, err)
	}
}

func TestSocketRefusesUnsafePaths(t *testing.T) {
	dir := privateDir(t)
	target := filepath.Join(dir, "existing")
	if err := os.WriteFile(target, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	shared := filepath.Join(dir, "shared")
	child := filepath.Join(shared, "child")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0777); err != nil {
		t.Fatal(err)
	}
	public := filepath.Join(dir, "public")
	if err := os.Mkdir(public, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(public, 0755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{target, link, link + "/s", dir + "/./s", "/tmp/../tmp/s", "@abstract", shared + "/s", child + "/s", public + "/s"} {
		if l, err := listenSocket(path, true); err == nil {
			l.Close()
			t.Fatalf("accepted unsafe socket path %s", path)
		}
	}
	if b, err := os.ReadFile(target); err != nil || string(b) != "keep" {
		t.Fatalf("preexisting file changed: %q, %v", b, err)
	}
}

func TestPrivateCredentialValidation(t *testing.T) {
	dir := privateDir(t)
	path := filepath.Join(dir, "password")
	if err := os.WriteFile(path, []byte("secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateFile(path, true); err != nil {
		t.Fatal(err)
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := validateFile(link, true); err == nil {
		t.Fatal("accepted symlink credential")
	}
	if err := os.Link(path, path+".copy"); err != nil {
		t.Fatal(err)
	}
	if err := validateFile(path, true); err == nil {
		t.Fatal("accepted multiply linked credential")
	}
	if err := os.Remove(path + ".copy"); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0640); err != nil {
		t.Fatal(err)
	}
	if err := validateFile(path, true); err == nil {
		t.Fatal("accepted group-readable credential")
	}
	fifo := filepath.Join(dir, "fifo")
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateFile(fifo, true); err == nil {
		t.Fatal("accepted FIFO in place of private credential")
	}
}
