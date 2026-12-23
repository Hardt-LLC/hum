package identity

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testOrigin = "http://127.0.0.1:8088"
const testPassword = "several words make a password"

func privateDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func localService(t *testing.T, dir string) *Service {
	t.Helper()
	s, err := New(context.Background(), Config{Directory: dir, TTL: 120}, testOrigin, map[string]string{"alice": "alice"})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func request(method, path, origin string, values url.Values, cookies ...*http.Cookie) *http.Request {
	r := httptest.NewRequest(method, testOrigin+"/_hum/edge/"+path, strings.NewReader(values.Encode()))
	if method == "POST" {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	return r
}

func serve(t *testing.T, s *Service, r *http.Request, status int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s: got %d, want %d: %s", r.Method, r.URL.Path, w.Code, status, w.Body.String())
	}
	return w
}

func login(t *testing.T, s *Service, password string) *http.Cookie {
	t.Helper()
	w := serve(t, s, request("POST", "login", testOrigin, url.Values{"user": {"alice"}, "password": {password}}), 303)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Domain != "" || cookies[0].Path != "/" {
		t.Fatal("login must issue one host-only, HTTP-only, strict session cookie")
	}
	return cookies[0]
}

func TestInviteAccountLifecycle(t *testing.T) {
	dir := privateDir(t)
	s := localService(t, dir)
	first, err := Invite(dir, "alice")
	if err != nil {
		t.Fatal(err)
	}
	code, err := Invite(dir, "alice")
	if err != nil {
		t.Fatal(err)
	}
	checkStorage := func() {
		t.Helper()
		files, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			b, err := os.ReadFile(filepath.Join(dir, f.Name()))
			if err != nil {
				t.Fatal(err)
			}
			info, err := f.Info()
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm()&0077 != 0 || bytes.Contains(b, []byte(code)) || bytes.Contains(b, []byte(testPassword)) {
				t.Fatal("credentials are not protected at rest")
			}
		}
	}
	checkStorage()
	values := url.Values{"user": {"alice"}, "invite": {first}, "password": {testPassword}}
	serve(t, s, request("POST", "signup", testOrigin, values), 401)
	values.Set("invite", code)
	serve(t, s, request("POST", "signup", "http://127.0.0.1:8087", values), 403)
	serve(t, s, request("POST", "signup", testOrigin, values), 303)
	serve(t, s, request("POST", "signup", testOrigin, values), 401)
	if _, err = Invite(dir, "alice"); err == nil {
		t.Fatal("offline invite replaced an enrolled account")
	}
	checkStorage()
	a, b := login(t, s, testPassword), login(t, s, testPassword)
	r := request("GET", "account", "", nil, a)
	if u, ok := s.User(r); !ok || u != "alice" {
		t.Fatal("session missing principal")
	}
	r.Host = "127.0.0.1:8087"
	if _, ok := s.User(r); ok {
		t.Fatal("accepted session on another port")
	}
	if _, ok := s.User(request("GET", "account", "", nil, a, b)); ok {
		t.Fatal("accepted ambiguous session")
	}
	serve(t, s, request("POST", "logout", "", nil, a), 403)
	serve(t, s, request("POST", "logout", testOrigin, nil, a), 303)
	if _, ok := s.User(request("GET", "account", "", nil, a)); ok {
		t.Fatal("logout left the token valid")
	}
	c := login(t, s, testPassword)
	serve(t, s, request("POST", "password", testOrigin, url.Values{"current": {"incorrect"}, "password": {"new " + testPassword}}, b), 401)
	serve(t, s, request("POST", "password", testOrigin, url.Values{"current": {testPassword}, "password": {"new " + testPassword}}, b), 303)
	for _, cookie := range []*http.Cookie{b, c} {
		if _, ok := s.User(request("GET", "account", "", nil, cookie)); ok {
			t.Fatal("password change did not revoke every session")
		}
	}
	serve(t, s, request("POST", "login", testOrigin, url.Values{"user": {"alice"}, "password": {testPassword}}), 401)
	a, b = login(t, s, "new "+testPassword), login(t, s, "new "+testPassword)
	serve(t, s, request("POST", "revoke", testOrigin, nil, b), 303)
	for _, cookie := range []*http.Cookie{a, b} {
		if _, ok := s.User(request("GET", "account", "", nil, cookie)); ok {
			t.Fatal("revoke did not invalidate all sessions")
		}
	}
	c = login(t, s, "new "+testPassword)
	afterRestart := localService(t, dir)
	if _, ok := afterRestart.User(request("GET", "account", "", nil, c)); ok {
		t.Fatal("memory session survived restart")
	}
	login(t, afterRestart, "new "+testPassword)
	replacement, err := New(context.Background(), Config{Directory: dir}, testOrigin, map[string]string{"alice": "another-owner"})
	if err != nil {
		t.Fatal(err)
	}
	serve(t, replacement, request("POST", "login", testOrigin, url.Values{"user": {"alice"}, "password": {"new " + testPassword}}), 401)
}

func TestRevocationHasOneSessionAuthority(t *testing.T) {
	dir := privateDir(t)
	lock, err := Reserve(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := Reserve(dir); err == nil {
		t.Fatal("second gateway could ignore session revocation")
	}
	if _, err := Invite(dir, "alice"); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentRedemptionHasOneWinner(t *testing.T) {
	dir := privateDir(t)
	s := localService(t, dir)
	code, err := Invite(dir, "alice")
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan int, 4)
	for range 4 {
		go func() {
			<-start
			w := httptest.NewRecorder()
			s.ServeHTTP(w, request("POST", "signup", testOrigin, url.Values{"user": {"alice"}, "password": {testPassword}, "invite": {code}}))
			results <- w.Code
		}()
	}
	close(start)
	accepted := 0
	for range 4 {
		switch status := <-results; status {
		case 303:
			accepted++
		case 401, 429:
		default:
			t.Fatalf("unexpected enrollment status %d", status)
		}
	}
	if accepted != 1 {
		t.Fatalf("one invitation created %d accounts", accepted)
	}
	login(t, s, testPassword)
}

func TestEnrollmentRejectsDisabledUserAndMalformedRequests(t *testing.T) {
	dir := privateDir(t)
	s := localService(t, dir)
	code, err := Invite(dir, "other")
	if err != nil {
		t.Fatal(err)
	}
	v := url.Values{"user": {"other"}, "invite": {code}, "password": {testPassword}}
	serve(t, s, request("POST", "signup", testOrigin, v), 401)
	v.Set("user", "alice")
	serve(t, s, request("POST", "signup", testOrigin, v), 401)
	serve(t, s, request("POST", "login?password=ignored", testOrigin, v), 400)
	r := request("POST", "login", testOrigin, nil)
	r.Header.Add("Origin", testOrigin)
	serve(t, s, r, 403)
	r = request("POST", "signup", testOrigin, nil)
	r.Header.Set("Content-Type", "application/json")
	serve(t, s, r, 415)
	serve(t, s, request("POST", "login", testOrigin, url.Values{"password": {strings.Repeat("a", 10000)}}), 413)
	for range 30 {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, request("POST", "signup", testOrigin, v))
	}
	serve(t, s, request("POST", "signup", testOrigin, v), 429)
}

func TestPrivateDirectoryAndRecordChecks(t *testing.T) {
	dir := privateDir(t)
	if _, err := Invite(dir, "../account"); err == nil {
		t.Fatal("invalid native username accepted")
	}
	if _, err := Invite(dir, "alice"); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 {
		t.Fatalf("expected one account record: %v", err)
	}
	path := filepath.Join(dir, files[0].Name())
	if err = os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err = Invite(dir, "alice"); err == nil {
		t.Fatal("accepted public credential record")
	}
	if err = os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(privateDir(t), "outside")
	if err = os.WriteFile(outside, []byte("untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(outside, path); err != nil {
		t.Fatal(err)
	}
	if _, err = Invite(dir, "alice"); err == nil {
		t.Fatal("accepted symlink record")
	}
	b, err := os.ReadFile(outside)
	if err != nil || string(b) != "untouched" {
		t.Fatal("modified unrelated file")
	}
	if err = os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err = New(context.Background(), Config{Directory: dir}, testOrigin, nil); err == nil {
		t.Fatal("accepted public credential directory")
	}
}

func TestSessionExpiryAndCapacity(t *testing.T) {
	s := localService(t, privateDir(t))
	var cookie *http.Cookie
	for range maxSessions {
		w := httptest.NewRecorder()
		if !s.issue(w, request("GET", "account", "", nil), "alice") {
			t.Fatal("session refused before limit")
		}
		cookie = w.Result().Cookies()[0]
	}
	if s.issue(httptest.NewRecorder(), request("GET", "account", "", nil), "alice") {
		t.Fatal("session table grew past its bound")
	}
	for k, session := range s.sessions {
		session.expires = time.Now().Add(-time.Second)
		s.sessions[k] = session
	}
	if _, ok := s.User(request("GET", "account", "", nil, cookie)); ok {
		t.Fatal("expired cookie authenticated")
	}
	if !s.issue(httptest.NewRecorder(), request("GET", "account", "", nil), "alice") {
		t.Fatal("expired sessions still block login")
	}
}
