package objects

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func s3Config(endpoint string) S3 {
	return S3{Endpoint: endpoint, Bucket: "hum-test", Region: "us-east-1", AccessKeyID: "test-access", SecretAccessKey: "test-secret"}
}
func TestInvalidS3Origins(t *testing.T) {
	for _, ep := range []string{"http://s3.example", "http://127.0.0.1.example", "http://localhost", "https://test-secret@host", "https://host?", "https://host#", "https://host/../", "https://host:0", "https://host:99999", "https://host/%2e"} {
		c := s3Config(ep)
		if _, err := New(Config{S3: &c}); err == nil || strings.Contains(err.Error(), "test-secret") {
			t.Fatal("origin accepted or echoed")
		}
	}
}
func TestS3RejectsRedirectsAndFalseAcknowledgments(t *testing.T) {
	var requests atomic.Int32
	trap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests.Add(1) }))
	defer trap.Close()
	for _, status := range []int{307, 200, 412} {
		origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.Copy(io.Discard, r.Body)
			w.Header().Set("Location", trap.URL)
			w.WriteHeader(status)
			io.WriteString(w, "private upstream message")
		}))
		c := s3Config(origin.URL)
		s := openStore(t, Config{S3: &c})
		w := call(s, httptest.NewRequest("POST", filesURL, strings.NewReader("content")), "alice")
		origin.Close()
		want := 503
		if status == 412 {
			want = 409
		}
		if w.Code != want || strings.Contains(w.Body.String(), "private upstream") {
			t.Fatalf("status %d: %d %s", status, w.Code, w.Body)
		}
	}
	if requests.Load() != 0 {
		t.Fatal("followed a signed redirect")
	}
}

// The same disposable VersityGW executable used by this project's host tests
// validates actual signatures, private reads, metadata and conditional writes.
func TestVersityGW(t *testing.T) {
	exe := os.Getenv("HUM_TEST_S3_GATEWAY")
	if exe == "" {
		t.Skip("set HUM_TEST_S3_GATEWAY to the pinned VersityGW executable")
	}
	if !filepath.IsAbs(exe) {
		t.Fatal("HUM_TEST_S3_GATEWAY must be absolute")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	listener.Close()
	c := s3Config("http://" + addr)
	c.AccessKeyID = newID()
	c.SecretAccessKey = newID()
	cmd := exec.Command(exe, "--port", addr, "posix", privateDir(t))
	cmd.Env = []string{"ROOT_ACCESS_KEY=" + c.AccessKeyID, "ROOT_SECRET_KEY=" + c.SecretAccessKey, "PATH=" + os.Getenv("PATH")}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	s := openStore(t, Config{S3: &c})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for {
		conn, err := (&net.Dialer{}).DialContext(ctx, "tcp4", addr)
		if err == nil {
			conn.Close()
			break
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal("VersityGW did not become ready")
		case <-time.After(25 * time.Millisecond):
		}
	}
	res, err := s.remote.request(ctx, "PUT", "/"+c.Bucket, nil, nil, 0, emptyHash)
	if err != nil {
		t.Fatal("could not create disposable bucket")
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("create bucket: %d", res.StatusCode)
	}
	data := bytes.Repeat([]byte{0, 255, 23}, (1<<20)+3)
	r := httptest.NewRequest("POST", filesURL, bytes.NewReader(data))
	r.Header.Set("Content-Disposition", `attachment; filename="report.bin"`)
	id, name, _, size := create(t, s, r)
	if name != "report.bin" || size != int64(len(data)) {
		t.Fatal(name, size)
	}
	other := openStore(t, Config{S3: &c})
	checkRead(t, other, id, name, data)
	key := objectKey("alice", id)
	err = other.remote.put(ctx, key, "replacement", bytes.NewReader(nil), 0, emptyHash)
	if err != conflict {
		t.Fatalf("overwrite: %v", err)
	}
	checkRead(t, s, id, name, data)
	res, err = http.Get(c.Endpoint + s.remote.path(key))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("anonymous access: %d", res.StatusCode)
	}
	empty, emptyName, _, _ := create(t, s, httptest.NewRequest("POST", filesURL, nil))
	checkRead(t, other, empty, emptyName, nil)
}
