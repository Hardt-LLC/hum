package objects

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const filesURL = "/_hum/edge/files"

func privateDir(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(d, 0700); err != nil {
		t.Fatal(err)
	}
	return d
}

func openStore(t *testing.T, c Config) *Store {
	t.Helper()
	s, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func call(s *Store, r *http.Request, user string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.Serve(w, r, user)
	return w
}

func create(t *testing.T, s *Store, r *http.Request) (id, name, ct string, size int64) {
	t.Helper()
	w := call(s, r, "alice")
	var m struct {
		ID, Name    string
		ContentType string `json:"content_type"`
		Size        int64
	}
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(m.ID) {
		t.Fatalf("upload: %d %q", w.Code, w.Body)
	}
	return m.ID, m.Name, m.ContentType, m.Size
}

func checkRead(t *testing.T, s *Store, id, name string, data []byte) {
	t.Helper()
	for _, method := range []string{"HEAD", "GET"} {
		path := filesURL + "/" + id
		if w := call(s, httptest.NewRequest(method, path, nil), "bob"); w.Code != 404 {
			t.Fatalf("cross-owner %s: %d", method, w.Code)
		}
		w := call(s, httptest.NewRequest(method, path, nil), "alice")
		disposition, params, err := mime.ParseMediaType(w.Header().Get("Content-Disposition"))
		if w.Code != 200 || err != nil || disposition != "attachment" || params["filename"] != name || w.Header().Get("Content-Type") != "application/octet-stream" || w.Header().Get("X-Content-Type-Options") != "nosniff" || w.Result().ContentLength != int64(len(data)) {
			t.Fatalf("%s: %d %v", method, w.Code, w.Header())
		}
		if (method == "GET" && !bytes.Equal(w.Body.Bytes(), data)) || (method == "HEAD" && w.Body.Len() != 0) {
			t.Fatalf("%s incorrect body", method)
		}
	}
}

func TestLocalMultipartRoundTripAfterRestart(t *testing.T) {
	c := Config{Directory: privateDir(t)}
	s := openStore(t, c)
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	p, err := form.CreateFormFile("file", "café.bin")
	if err != nil {
		t.Fatal(err)
	}
	data := bytes.Repeat([]byte{0xff, 0, '\n'}, (1<<20)+1)
	if _, err = p.Write(data); err != nil {
		t.Fatal(err)
	}
	if err = form.Close(); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", filesURL, &buf)
	r.Header.Set("Content-Type", form.FormDataContentType())
	id, name, ct, size := create(t, s, r)
	if name != "café.bin" || ct != "application/octet-stream" || size != int64(len(data)) {
		t.Fatal(name, ct, size)
	}
	checkRead(t, openStore(t, c), id, name, data)
}

type brokenReader struct{}

func (brokenReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

type zeroes struct{}

func (zeroes) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestRejectedUploadsLeaveNothing(t *testing.T) {
	root := privateDir(t)
	s := openStore(t, Config{Directory: root})
	multi := `multipart/form-data; boundary=xyz`
	part := "--xyz\r\nContent-Disposition: form-data; name=\"file\"; filename=\"f\"\r\n\r\na\r\n"
	for _, tc := range []struct {
		name, ct string
		body     io.Reader
		status   int
	}{
		{"oversize chunked", "application/octet-stream", io.LimitReader(zeroes{}, (32<<20)+1), 413},
		{"dropped connection", "application/octet-stream", io.MultiReader(strings.NewReader("prefix"), brokenReader{}), 400},
		{"truncated multipart", multi, strings.NewReader(part), 400},
		{"second file", multi, strings.NewReader(part + part + "--xyz--\r\n"), 400},
		{"path in name", multi, strings.NewReader(strings.Replace(part, `filename="f"`, `filename="../f"`, 1) + "--xyz--\r\n"), 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", filesURL, tc.body)
			r.Header.Set("Content-Type", tc.ct)
			if w := call(s, r, "alice"); w.Code != tc.status {
				t.Fatalf("got %d, want %d", w.Code, tc.status)
			}
		})
	}
	r := httptest.NewRequest("POST", filesURL, strings.NewReader("short"))
	r.ContentLength = 6
	if w := call(s, r, "alice"); w.Code != 400 {
		t.Fatalf("incomplete body: %d", w.Code)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r = httptest.NewRequest("POST", filesURL, strings.NewReader("complete")).WithContext(ctx)
	if w := call(s, r, "alice"); w.Code == 201 {
		t.Fatal("published canceled request")
	}
	items, err := os.ReadDir(root)
	if err != nil || len(items) != 0 {
		t.Fatalf("rejected uploads left entries: %v %v", items, err)
	}
}

func TestCrashRecoveryKeepsActiveStreams(t *testing.T) {
	dir := privateDir(t)
	c := Config{Directory: dir}
	s := openStore(t, c)
	d, err := s.dir.open()
	if err != nil {
		t.Fatal(err)
	}
	f, temp, err := stage(d, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = New(c); err == nil {
		t.Fatal("recovery overlapped an active upload")
	}
	path := filepath.Join(dir, temp)
	if _, err = os.Stat(path); err != nil {
		t.Fatal(err)
	}
	f.Close()
	d.Close()
	openStore(t, c)
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("interrupted upload survived recovery")
	}
}

func TestPrivateStorage(t *testing.T) {
	dir := privateDir(t)
	alias := filepath.Join(privateDir(t), "link")
	if err := os.Symlink(dir, alias); err != nil {
		t.Fatal(err)
	}
	for _, c := range []Config{{}, {Directory: alias}, {Directory: dir, S3: &S3{}}} {
		if _, err := New(c); err == nil {
			t.Fatal("accepted unsafe or ambiguous configuration")
		}
	}
	s := openStore(t, Config{Directory: dir})
	id, _, _, _ := create(t, s, httptest.NewRequest("POST", filesURL, strings.NewReader("private")))
	items, err := os.ReadDir(dir)
	if err != nil || len(items) != 1 {
		t.Fatalf("object: %v %v", items, err)
	}
	file := filepath.Join(dir, items[0].Name())
	link := filepath.Join(privateDir(t), "link")
	if err = os.Link(file, link); err != nil {
		t.Fatal(err)
	}
	get := func() {
		t.Helper()
		w := call(s, httptest.NewRequest("GET", filesURL+"/"+id, nil), "alice")
		if w.Code == 200 || strings.Contains(w.Body.String(), "private") {
			t.Fatal("served an unsafe entry")
		}
	}
	get()
	if err = os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(file, 0644); err != nil {
		t.Fatal(err)
	}
	get()
	if err = os.Chmod(file, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	get()
	if _, err = New(Config{Directory: dir}); err == nil {
		t.Fatal("accepted non-private directory")
	}
}

func TestRawStreamStagesBeforeEndAndNeverOverwrites(t *testing.T) {
	root := privateDir(t)
	s := openStore(t, Config{Directory: root})
	r, w := io.Pipe()
	defer w.Close()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- call(s, httptest.NewRequest("POST", filesURL, r), "alice"); r.Close() }()
	data := bytes.Repeat([]byte("blocked-input"), 1<<15)
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	items, err := os.ReadDir(root)
	if err != nil || len(items) != 1 {
		t.Fatalf("staging: %v %v", items, err)
	}
	info, err := items[0].Info()
	if err != nil || info.Size() < int64(len(data)/2) {
		t.Fatal("producer advanced without streaming the payload to disk")
	}
	w.Close()
	resp := <-done
	var result struct{ ID, Name string }
	if resp.Code != 201 || json.Unmarshal(resp.Body.Bytes(), &result) != nil {
		t.Fatal("stream was not committed")
	}
	d, err := s.dir.open()
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	f, temp, err := stage(d, false)
	if err != nil {
		t.Fatal(err)
	}
	defer discard(d, temp)
	defer f.Close()
	if err = writePrefix(f, "new"); err != nil {
		t.Fatal(err)
	}
	if err = publish(context.Background(), d, temp, objectKey("alice", result.ID), f, 0); err != conflict {
		t.Fatalf("overwrite: %v", err)
	}
	checkRead(t, s, result.ID, result.Name, data)
}

// A blocked network producer must occupy only one slot; saturation fails fast,
// and a disconnect releases the slot and removes all staged bytes.
type notifyReader struct {
	io.Reader
	entered chan struct{}
}

func (r *notifyReader) Read(p []byte) (int, error) {
	if r.entered != nil {
		close(r.entered)
		r.entered = nil
	}
	return r.Reader.Read(p)
}
func TestBoundedConcurrentStreams(t *testing.T) {
	s := openStore(t, Config{Directory: privateDir(t)})
	var writers []*io.PipeWriter
	var done []chan int
	for range cap(s.slots) {
		r, w := io.Pipe()
		writers = append(writers, w)
		t.Cleanup(func() { w.Close() })
		entered := make(chan struct{})
		result := make(chan int, 1)
		done = append(done, result)
		go func() {
			result <- call(s, httptest.NewRequest("POST", filesURL, &notifyReader{r, entered}), "alice").Code
		}()
		select {
		case <-entered:
		case code := <-result:
			t.Fatalf("upload rejected before reading: %d", code)
		}
	}
	if w := call(s, httptest.NewRequest("POST", filesURL, nil), "alice"); w.Code != 429 {
		t.Fatalf("saturated: %d", w.Code)
	}
	for i, w := range writers {
		w.CloseWithError(errors.New("disconnected"))
		if <-done[i] == 201 {
			t.Fatal("published aborted stream")
		}
	}
	id, name, _, _ := create(t, s, httptest.NewRequest("POST", filesURL, nil))
	checkRead(t, s, id, name, nil)
}
