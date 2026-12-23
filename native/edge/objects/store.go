// Package objects stores private attachments for requests authorized by the gateway.
package objects

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	filesPath  = "/_hum/edge/files"
	binaryType = "application/octet-stream"
	maxPayload = 32 << 20
)

type Config struct {
	Directory string `json:"directory"`
	S3        *S3    `json:"s3"`
}

type Store struct {
	dir    directory
	remote *s3Client
	slots  chan struct{}
}

type metadata struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
}

type failure int

func (f failure) Error() string { return http.StatusText(int(f)) }

const (
	badInput    failure = 400
	missing     failure = 404
	conflict    failure = 409
	tooLarge    failure = 413
	unsupported failure = 415
	unavailable failure = 503
)

// New selects exactly one durable backend. Local storage must already exist.
func New(config Config) (*Store, error) {
	if (config.Directory == "") == (config.S3 == nil) {
		return nil, errors.New("select exactly one object store")
	}
	s := &Store{slots: make(chan struct{}, 4)}
	path := config.Directory
	if config.S3 != nil {
		var err error
		s.remote, err = newS3(*config.S3)
		if err != nil {
			return nil, err
		}
		// System temp aliases are permitted only for an anonymous S3 spool.
		path, err = filepath.EvalSymlinks(os.TempDir())
		if err != nil {
			return nil, unavailable
		}
	}
	var err error
	s.dir, err = newDirectory(path, s.remote == nil)
	if err != nil {
		return nil, errors.New("object storage directory is not safe or accessible")
	}
	return s, nil
}

func newID() string { var id [16]byte; rand.Read(id[:]); return hex.EncodeToString(id[:]) }
func objectKey(user, id string) string {
	sum := sha256.Sum256([]byte(user + "\x00" + id))
	return hex.EncodeToString(sum[:])
}
func validID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// Serve must be called only after Rattle has granted the operation to user.
func (s *Store) Serve(w http.ResponseWriter, r *http.Request, user string) {
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if user == "" {
		http.Error(w, "Unauthorized", 401)
		return
	}
	path := r.URL.EscapedPath()
	id, _ := strings.CutPrefix(path, filesPath+"/")
	switch {
	case path == filesPath:
		if r.Method != "POST" {
			w.Header().Set("Allow", "POST")
			http.Error(w, "Method Not Allowed", 405)
			return
		}
	case strings.HasPrefix(path, filesPath+"/") && validID(id):
		if r.Method != "GET" && r.Method != "HEAD" {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method Not Allowed", 405)
			return
		}
	default:
		http.NotFound(w, r)
		return
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		http.Error(w, "Too Many Requests", 429)
		return
	}
	var err error
	if r.Method == "POST" {
		err = s.upload(w, r, user)
	} else {
		err = s.download(w, r, objectKey(user, id))
	}
	if err != nil {
		status := unavailable
		errors.As(err, &status)
		http.Error(w, status.Error(), int(status))
	}
}

func (s *Store) upload(w http.ResponseWriter, r *http.Request, user string) error {
	in, err := readInput(w, r)
	if err != nil {
		return err
	}
	id := newID()
	key := objectKey(user, id)
	d, err := s.dir.open()
	if err != nil {
		return err
	}
	defer d.Close()
	f, temp, err := stage(d, s.remote != nil)
	if err != nil {
		return err
	}
	defer f.Close()
	if temp != "" {
		defer discard(d, temp)
	}
	var dst io.Writer = f
	var h hash.Hash
	// The signed PUT needs a payload hash. Compute it during the spool write.
	if s.remote != nil {
		h = sha256.New()
		dst = io.MultiWriter(f, h)
	} else if err = writePrefix(f, in.name); err != nil {
		return err
	}
	size, err := in.copyTo(dst)
	if err != nil {
		return err
	}
	if err = r.Context().Err(); err != nil {
		return err
	}
	if s.remote != nil {
		err = s.remote.put(r.Context(), key, in.name, f, size, hex.EncodeToString(h.Sum(nil)))
	} else {
		err = publish(r.Context(), d, temp, key, f, size)
	}
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(201)
	_ = json.NewEncoder(w).Encode(metadata{ID: id, Name: in.name, ContentType: in.contentType, Size: size})
	return nil
}

type object struct {
	io.ReadCloser
	name string
	size int64
}

func (s *Store) download(w http.ResponseWriter, r *http.Request, key string) error {
	var obj object
	var err error
	if s.remote != nil {
		obj, err = s.remote.get(r.Context(), r.Method, key)
	} else {
		obj, err = s.dir.get(key)
	}
	if err != nil {
		return err
	}
	defer obj.Close()
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": obj.name}))
	w.Header().Set("Content-Type", binaryType)
	w.Header().Set("Content-Length", strconv.FormatInt(obj.size, 10))
	w.WriteHeader(200)
	if r.Method == "GET" {
		if _, err = io.CopyN(w, obj, obj.size); err != nil {
			panic(http.ErrAbortHandler)
		}
	} // Never turn a truncated stream into a complete response.
	return nil
}
