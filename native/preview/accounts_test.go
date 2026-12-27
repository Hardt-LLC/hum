package preview

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"
)

const accountTestHost = "hum-31001.localhost:31001"
const accountTestPath = "/_hum/session"
const accountTestPassword = "local + & café passphrase"

func accountTestRequest(method, target, body string) *http.Request {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	r.Host = accountTestHost
	if method != "GET" && method != "HEAD" {
		r.Header.Set("Origin", "http://"+accountTestHost)
	}
	if method == "POST" {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	return r
}

func accountTestSubmit(action, user, password string) *http.Request {
	return accountTestRequest("POST", accountTestPath, url.Values{"action": {action}, "username": {user}, "password": {password}}.Encode())
}

func accountTestSend(t *testing.T, handler http.Handler, r *http.Request, status int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s: expected %d, got %d", r.Method, r.URL.Path, status, w.Code)
	}
	return w
}

func TestPreviewAccountRoundTrip(t *testing.T) {
	a := NewAccounts(accountTestHost)
	var queued *http.Request
	app := a.Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queued = r
		io.WriteString(w, Principal(r))
	}))
	page := func(path string) string {
		r := accountTestRequest("GET", path, "")
		r.Header.Set("Accept", "text/html")
		return accountTestSend(t, app, r, 200).Body.String()
	}
	for _, view := range []struct{ path, label, link string }{
		{accountTestPath, "Sign in", "Create an account"},
		{accountTestPath + "?signup", "New password", "Create account"},
	} {
		html := page(view.path)
		for _, text := range []string{view.label, view.link, `for="username"`, `for="password"`, `method="post"`, `href="/app.css"`, `class="access"`} {
			if !strings.Contains(html, text) {
				t.Fatalf("%s missing %q", view.path, text)
			}
		}
	}
	signup := accountTestSend(t, app, accountTestSubmit("signup", "writer", accountTestPassword), 303)
	cookies := signup.Result().Cookies()
	if signup.Header().Get("Location") != "/" || len(cookies) != 1 {
		t.Fatal("signup did not redirect to the app with a session")
	}
	first := cookies[0]
	if first.Name != "hum" || first.Domain != "" || first.Path != "/" || !first.HttpOnly || first.SameSite != http.SameSiteStrictMode || first.MaxAge <= 0 {
		t.Fatal("session is not a temporary host-only HttpOnly SameSite=Strict cookie")
	}
	authed := func(cookie *http.Cookie) *http.Request {
		r := accountTestRequest("GET", "/api/workspaces", "")
		r.AddCookie(cookie)
		return r
	}
	principal := accountTestSend(t, app, authed(first), 200).Body.String()
	if !regexp.MustCompile(`^local\.[a-f0-9]{32}\.writer$`).MatchString(principal) {
		t.Fatal("worker did not receive the opaque local principal")
	}
	oldRequest := queued
	alias := authed(first)
	alias.Host = "127.0.0.1:31001"
	accountTestSend(t, app, alias, 401)
	alias = accountTestRequest("GET", "/", "")
	alias.Host = "127.0.0.1:31001"
	alias.Header.Set("Accept", "text/html")
	alias.AddCookie(first)
	if w := accountTestSend(t, app, alias, 303); w.Header().Get("Location") != "http://"+accountTestHost+accountTestPath || w.Header().Get("Set-Cookie") != "" {
		t.Fatal("loopback alias must redirect without accepting or issuing credentials")
	}
	alias = accountTestRequest("POST", accountTestPath, "logout=1")
	alias.Host = "127.0.0.1:31001"
	alias.Header.Set("Origin", "http://"+alias.Host)
	alias.AddCookie(first)
	accountTestSend(t, app, alias, 403)
	restarted := NewAccounts(accountTestHost).Protect(http.NotFoundHandler())
	accountTestSend(t, restarted, authed(first), 401)
	r := authed(first)
	r.Host = "hum-31002.localhost:31002"
	accountTestSend(t, app, r, 403)
	r = authed(first)
	r.Header.Add("Cookie", `hum="invalid`)
	accountTestSend(t, app, r, 401)
	r = authed(first)
	r.Header.Set("Authorization", "Bearer invalid")
	accountTestSend(t, app, r, 401)
	accountTestSend(t, app, accountTestSubmit("signup", "writer", "a different long password"), 409)
	invalid := accountTestSend(t, app, accountTestSubmit("login", "writer", "a different long password"), 401)
	if invalid.Header().Get("Set-Cookie") != "" || strings.Contains(invalid.Body.String(), "a different long password") {
		t.Fatal("credential failure disclosed a secret or issued a cookie")
	}
	login := accountTestSubmit("login", "writer", accountTestPassword)
	login.AddCookie(first)
	second := accountTestSend(t, app, login, 303).Result().Cookies()[0]
	if first.Value == second.Value || Principal(oldRequest) != "" {
		t.Fatal("reauthentication did not invalidate the prior session")
	}
	accountTestSend(t, app, authed(first), 401)
	if accountTestSend(t, app, authed(second), 200).Body.String() != principal {
		t.Fatal("sign-in changed account identity")
	}
	info := accountTestRequest("GET", accountTestPath, "")
	info.AddCookie(second)
	var profile struct{ User string }
	if err := json.Unmarshal(accountTestSend(t, app, info, 200).Body.Bytes(), &profile); err != nil || profile.User != "writer" {
		t.Fatal("missing session username")
	}
	logout := accountTestRequest("POST", accountTestPath, "logout=1")
	logout.AddCookie(second)
	logout.Header.Del("Origin")
	accountTestSend(t, app, logout, 403)
	if accountTestSend(t, app, authed(second), 200).Body.String() != principal {
		t.Fatal("cross-origin logout revoked the session")
	}
	logout.Header.Set("Origin", "http://"+accountTestHost)
	result := accountTestSend(t, app, logout, 303)
	if result.Header().Get("Location") != accountTestPath || result.Result().Cookies()[0].MaxAge >= 0 || Principal(queued) != "" {
		t.Fatal("logout did not revoke the session and clear its cookie")
	}
	accountTestSend(t, app, authed(second), 401)
	logout = accountTestRequest("DELETE", accountTestPath, "")
	logout.AddCookie(second)
	accountTestSend(t, app, logout, 401)
}

func TestPreviewAccountRequestBoundary(t *testing.T) {
	app := NewAccounts(accountTestHost).Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/app.css" || r.Method != "GET" || Principal(r) != "" {
			t.Error("unauthorized request reached the application")
		}
		w.WriteHeader(200)
	}))
	accountTestSend(t, app, accountTestRequest("GET", "/app.css", ""), 200)
	home := accountTestRequest("GET", "/", "")
	home.Header.Set("Accept", "text/html")
	if accountTestSend(t, app, home, 303).Header().Get("Location") != accountTestPath {
		t.Fatal("anonymous HTML navigation did not go to sign-in")
	}
	api := accountTestRequest("GET", "/api/workspaces", "")
	api.Header.Set("Accept", "text/html")
	api.Header.Set("X-Hum-User", "writer")
	accountTestSend(t, app, api, 401)
	write := accountTestRequest("POST", "/app.css", "")
	write.Header.Set("Accept", "text/html")
	accountTestSend(t, app, write, 401)
	write.Header.Del("Origin")
	accountTestSend(t, app, write, 403)
	for _, tc := range []struct {
		name   string
		edit   func(*http.Request)
		status int
	}{
		{"absent origin", func(r *http.Request) { r.Header.Del("Origin") }, 403},
		{"other port", func(r *http.Request) { r.Header.Set("Origin", "http://hum-31001.localhost:31002") }, 403},
		{"null origin", func(r *http.Request) { r.Header.Set("Origin", "null") }, 403},
		{"origin list", func(r *http.Request) { r.Header.Add("Origin", "http://"+accountTestHost) }, 403},
		{"rebinding", func(r *http.Request) { r.Host = "localhost:31001"; r.Header.Set("X-Forwarded-Host", accountTestHost) }, 403},
		{"fetch metadata", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"preflight", func(r *http.Request) { r.Header.Set("Access-Control-Request-Method", "POST") }, 403},
		{"bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer untrusted") }, 401},
		{"wrong method", func(r *http.Request) { r.Method = "PATCH" }, 405},
		{"invalid target", func(r *http.Request) { r.RequestURI += "#fragment" }, 400},
		{"oversized target", func(r *http.Request) { r.RequestURI += "?" + strings.Repeat("x", 4096) }, 414},
		{"ambiguous transfer coding", func(r *http.Request) { r.TransferEncoding = []string{"gzip", "chunked"} }, 415},
		{"compressed body", func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") }, 415},
		{"duplicate type", func(r *http.Request) { r.Header.Add("Content-Type", "application/x-www-form-urlencoded") }, 415},
		{"wrong type", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }, 415},
		{"wrong charset", func(r *http.Request) { r.Header.Set("Content-Type", "application/x-www-form-urlencoded; charset=iso-8859-1") }, 415},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := accountTestSubmit("signup", "writer", accountTestPassword)
			tc.edit(r)
			w := accountTestSend(t, app, r, tc.status)
			if w.Header().Get("Set-Cookie") != "" {
				t.Fatal("invalid request issued cookie")
			}
		})
	}
	for _, fields := range []string{
		"action=signup&username=user&password=short", "action=signup&username=user&password=" + strings.Repeat("x", 129),
		"action=signup&username=Writer&password=a-valid-password", "action=signup&username=user&password=a-valid-password%00",
		"action=signup&username=user&password=a-valid-password%FF", "action=signup&username=user&password=a-valid-password%",
		"action=signup&username=user&password=a-valid-password&username=second", "action=signup&username=user&password=a-valid-password&roles=admin",
		"action=signup&username=user", "logout=1&action=signup", "action=reset&username=user&password=a-valid-password",
	} {
		r := accountTestRequest("POST", accountTestPath, fields)
		r.Header.Set("Accept", "text/html")
		w := accountTestSend(t, app, r, 422)
		if strings.Contains(w.Body.String(), "a-valid-password") || w.Header().Get("Set-Cookie") != "" {
			t.Fatal("rejected form echoed credentials or issued a session")
		}
	}
	oversize := accountTestRequest("POST", accountTestPath, strings.Repeat("x", 2049))
	oversize.ContentLength = -1
	accountTestSend(t, app, oversize, 413)
	accountTestSend(t, app, accountTestRequest("GET", accountTestPath, "unexpected"), 400)
}

func TestPreviewQueuedLoginCannotUndoLogout(t *testing.T) {
	app := NewAccounts(accountTestHost).Protect(http.NotFoundHandler())
	first := accountTestSend(t, app, accountTestSubmit("signup", "writer", accountTestPassword), 303).Result().Cookies()[0]
	reader, writer := io.Pipe()
	defer writer.Close()
	login := accountTestRequest("POST", accountTestPath, "")
	login.Body = reader
	login.ContentLength = -1
	login.AddCookie(first)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		defer reader.Close()
		w := httptest.NewRecorder()
		app.ServeHTTP(w, login)
		done <- w
	}()
	// A successful pipe write means the handler has admitted the old session
	// and has started consuming this form. Pause it there while revoking it.
	if _, err := io.WriteString(writer, "action=login&"); err != nil {
		t.Fatal(err)
	}
	logout := accountTestRequest("DELETE", accountTestPath, "")
	logout.AddCookie(first)
	accountTestSend(t, app, logout, 204)
	if _, err := io.WriteString(writer, url.Values{"username": {"writer"}, "password": {accountTestPassword}}.Encode()); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if w := <-done; w.Code != 401 || w.Header().Get("Set-Cookie") != "" {
		t.Fatal("login that raced with logout resurrected the session")
	}
}

func TestPreviewFullSessionTableDoesNotClaimName(t *testing.T) {
	a := NewAccounts(accountTestHost)
	now := time.Now()
	a.now = func() time.Time { return now }
	// Arrange a full store without deriving dozens of unrelated passwords.
	for i := range 32 {
		a.sessions[[32]byte{byte(i+1)}] = accountSession{"existing", "existing", now.Add(time.Minute)}
	}
	app := a.Protect(http.NotFoundHandler())
	accountTestSend(t, app, accountTestSubmit("signup", "reader", "uncommitted password"), 503)
	now = now.Add(time.Minute)
	accountTestSend(t, app, accountTestSubmit("signup", "reader", accountTestPassword), 303)
	accountTestSend(t, app, accountTestSubmit("login", "reader", "uncommitted password"), 401)
}

func TestPreviewAccountExpiryAndGuessLimit(t *testing.T) {
	a := NewAccounts(accountTestHost)
	now := time.Now()
	a.now = func() time.Time { return now }
	app := a.Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, Principal(r)) }))
	cookie := accountTestSend(t, app, accountTestSubmit("signup", "reader", accountTestPassword), 303).Result().Cookies()[0]
	for range 7 {
		accountTestSend(t, app, accountTestSubmit("login", "reader", "wrong passphrase"), 401)
	}
	limited := accountTestSend(t, app, accountTestSubmit("login", "reader", accountTestPassword), 429)
	if limited.Header().Get("Retry-After") == "" {
		t.Fatal("rate limit did not indicate when to retry")
	}
	now = now.Add(time.Duration(cookie.MaxAge)*time.Second - time.Second)
	r := accountTestRequest("GET", "/api/workspaces", "")
	r.AddCookie(cookie)
	accountTestSend(t, app, r, 200)
	now = now.Add(time.Second)
	accountTestSend(t, app, r, 401)
	fresh := accountTestSend(t, app, accountTestSubmit("login", "reader", accountTestPassword), 303).Result().Cookies()[0]
	logout := accountTestRequest("DELETE", accountTestPath, "")
	logout.AddCookie(fresh)
	accountTestSend(t, app, logout, 204)
}
