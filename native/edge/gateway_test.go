package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"hum/edge/identity"
	"hum/edge/objects"
)

func backend(t *testing.T, next http.HandlerFunc) int {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+strings.Repeat("a", 64) {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/edge/subject" {
			fmt.Fprint(w, "171bdf0b95bd2b9630f653f908d6753a58300f8248e102dc477e768801dfd227")
			return
		}
		if r.URL.Path == "/edge/identity" {
			fmt.Fprint(w, "operator")
			return
		}
		if r.URL.Path == "/edge/ready" {
			w.WriteHeader(204)
			return
		}
		next(w, r)
	}))
	t.Cleanup(s.Close)
	return s.Listener.Addr().(*net.TCPAddr).Port
}

func edgeConfig(t *testing.T, port int) config {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	c := config{Port: 4417, BackendPort: port, KeyFile: filepath.Join(base, "keys"), ProbeUser: "operator", Identity: identity.Config{Directory: filepath.Join(base, "accounts")}, Objects: &objects.Config{Directory: filepath.Join(base, "objects")}}
	for _, dir := range []string{c.Identity.Directory, c.Objects.Directory} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(c.KeyFile, []byte("operator files "+strings.Repeat("a", 64)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestMachineOnlyCannotSignInOrProbe(t *testing.T) {
	c := edgeConfig(t, 4317)
	data := "operator machine-only-reader " + strings.Repeat("a", 64) + "\n" +
		"robot ops,machine-only,files " + strings.Repeat("b", 64) + "\n"
	if err := os.WriteFile(c.KeyFile, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	users, err := c.accounts()
	if err != nil || users["operator"].key == "" || users["robot"].key != "" {
		t.Fatalf("gateway did not isolate the exact machine role: %v", err)
	}
	c.ProbeUser = "robot"
	if _, err := c.accounts(); err == nil {
		t.Fatal("machine-only key admitted as gateway health principal")
	}
}

func start(t *testing.T, port int) (*gateway, *http.Cookie) {
	t.Helper()
	return signedGateway(t, edgeConfig(t, port))
}

func signedGateway(t *testing.T, c config) (*gateway, *http.Cookie) {
	t.Helper()
	return signedGatewayContext(t, context.Background(), c)
}

func signedGatewayContext(t *testing.T, ctx context.Context, c config) (*gateway, *http.Cookie) {
	t.Helper()
	g, err := newGateway(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	code, err := identity.Invite(c.Identity.Directory, g.principals["operator"].owner)
	if err != nil {
		t.Fatal(err)
	}
	form := url.Values{"user": {"operator"}, "password": {"three words together"}, "invite": {code}}
	post := func(path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/_hum/edge/"+path, strings.NewReader(form.Encode()))
		r.Host = g.host
		r.Header.Set("Origin", g.origin)
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != 303 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w
	}
	post("signup")
	form.Del("invite")
	return g, post("login").Result().Cookies()[0]
}

func TestAuthorityAndFilePolicy(t *testing.T) {
	var writes atomic.Int32
	var grant atomic.Bool
	port := backend(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Forwarded") != "" || r.Header.Get("X-User") != "" || r.Header.Get("Origin") != "" {
			t.Error("forwarded browser credentials or authority")
		}
		if r.URL.Path == "/edge/files" {
			if grant.Load() {
				w.WriteHeader(204)
			} else {
				w.WriteHeader(403)
			}
			return
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/notes?q=a%20b" {
			t.Error("unexpected application request")
		}
		data, err := io.ReadAll(r.Body)
		if err != nil || string(data) != "note" {
			t.Error("lost request body")
		}
		writes.Add(1)
		w.Header().Set("Set-Cookie", "poison=1")
		w.WriteHeader(201)
	})
	g, cookie := start(t, port)
	send := func(path, origin string, signed bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", path, strings.NewReader("note"))
		r.Host = g.host
		if signed {
			r.AddCookie(cookie)
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		r.Header.Set("Content-Type", "application/octet-stream")
		if strings.HasPrefix(path, "/notes") {
			r.Header.Set("Content-Type", "text/plain")
		}
		r.Header.Set("X-User", "other")
		r.Header.Set("Forwarded", "for=spoofed")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w
	}
	for _, tc := range []struct {
		path, origin string
		signed       bool
		code         int
	}{
		{"/notes", "", true, 403}, {"/notes", "http://127.0.0.1:9999", true, 403}, {"/notes", g.origin, false, 401},
		{g.origin + "/notes", g.origin, true, 400}, {"/notes", "null", true, 403},
		{"/_hum/native/session", g.origin, true, 404}, {"/%5fhum/native/session", g.origin, true, 404},
		{"/_hum/edge/files", g.origin, true, 403}, {"/notes?q=a%20b", g.origin, true, 201},
	} {
		w := send(tc.path, tc.origin, tc.signed)
		if w.Code != tc.code || w.Header().Get("Set-Cookie") != "" {
			t.Errorf("%s: %d want %d", tc.path, w.Code, tc.code)
		}
	}
	grant.Store(true)
	w := send("/_hum/edge/files", g.origin, true)
	var object struct {
		ID   string
		Size int
	}
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &object) != nil || object.Size != 4 {
		t.Fatalf("upload: %d %s", w.Code, w.Body.String())
	}
	grant.Store(false)
	r := httptest.NewRequest("GET", "/_hum/edge/files/"+object.ID, nil)
	r.Host = g.host
	r.AddCookie(cookie)
	w = httptest.NewRecorder()
	g.ServeHTTP(w, r)
	if w.Code != 403 || writes.Load() != 1 {
		t.Fatal("policy revocation ignored or unexpected application write")
	}
}

func TestCutoverRejectsUnhealthyAndDrainsWithoutReplay(t *testing.T) {
	entered, finish := make(chan struct{}), make(chan struct{})
	var writes atomic.Int32
	old := backend(t, func(w http.ResponseWriter, r *http.Request) {
		writes.Add(1)
		close(entered)
		<-finish
		fmt.Fprint(w, "old")
	})
	g, cookie := start(t, old)
	send := func(method string) string {
		r := httptest.NewRequest(method, "/", nil)
		r.Host = g.host
		r.AddCookie(cookie)
		r.Header.Set("Origin", g.origin)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w.Body.String()
	}
	done := make(chan string, 1)
	go func() { done <- send("POST") }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		close(finish)
		t.Fatal("write not dispatched")
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer bad.Close()
	if g.switchTo(context.Background(), bad.Listener.Addr().(*net.TCPAddr).Port) == nil {
		close(finish)
		t.Fatal("promoted a listener without authentication")
	}
	wrong := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/edge/ready" {
			w.WriteHeader(204)
			return
		}
		fmt.Fprint(w, "someone-else")
	}))
	defer wrong.Close()
	if g.switchTo(context.Background(), wrong.Listener.Addr().(*net.TCPAddr).Port) == nil {
		close(finish)
		t.Fatal("promoted a listener assigning the key to a different operator")
	}
	next := backend(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			writes.Add(1)
		}
		fmt.Fprint(w, "new")
	})
	if err := g.switchTo(context.Background(), next); err != nil {
		close(finish)
		t.Fatal(err)
	}
	if send("GET") != "new" || g.snapshot().Draining != 1 {
		close(finish)
		t.Fatal("new request did not switch or in-flight write was forgotten")
	}
	close(finish)
	if <-done != "old" || g.snapshot().Draining != 0 || writes.Load() != 1 {
		t.Fatal("lost or replayed in-flight write")
	}
}
