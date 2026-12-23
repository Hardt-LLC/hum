// Package identity authenticates native gateway users. It never receives a
// backend key or constructs grants; its only authority is the enabled user set.
package identity

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	prefix      = "/_hum/edge/"
	maxSessions = 256
	maxAttempts = 30
	maxForm     = 8192
)

type Config struct {
	Directory string `json:"directory"`
	TTL       int    `json:"ttl"`
	OIDC      *OIDC  `json:"oidc"`
}

type session struct {
	user    string
	expires time.Time
}

type Service struct {
	directory, origin, host, cookie string
	ttl                             int
	secure                          bool
	users                           map[string]string
	idp                             *provider
	hashing                         chan struct{}

	mu       sync.Mutex
	sessions map[[32]byte]session
	window   time.Time
	attempts int
}

func New(ctx context.Context, config Config, origin string, users map[string]string) (*Service, error) {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() != "127.0.0.1" || origin != u.Scheme+"://"+u.Host {
		return nil, errors.New("identity origin must be an HTTP or HTTPS IPv4 loopback origin")
	}
	secure := u.Scheme == "https"
	defaultPort := "80"
	if secure {
		defaultPort = "443"
	}
	port := u.Port()
	if u.Host == "127.0.0.1" {
		port = defaultPort
	} else if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 || strconv.FormatUint(n, 10) != port || u.Host != "127.0.0.1:"+port {
		return nil, errors.New("invalid identity origin port")
	}
	if port == defaultPort {
		u.Host = "127.0.0.1"
		origin = u.Scheme + "://" + u.Host
	}
	ttl := config.TTL
	if ttl == 0 {
		ttl = 3600
	}
	if ttl < 1 || ttl > 3600 {
		return nil, errors.New("identity ttl must be between 1 and 3600 seconds")
	}
	owners := make(map[string]string, len(users))
	for name, id := range users {
		if !nativeName.MatchString(name) || !nativeName.MatchString(id) || owners[id] != "" {
			return nil, errors.New("invalid native account binding")
		}
		owners[id] = name
	}
	dir, err := privateDirectory(config.Directory)
	if err != nil {
		return nil, err
	}
	if err := dir.Close(); err != nil {
		return nil, err
	}
	s := &Service{directory: config.Directory, origin: origin, host: u.Host, ttl: ttl, secure: secure, cookie: "hum_edge_" + port, users: maps.Clone(users), hashing: make(chan struct{}, 1), sessions: make(map[[32]byte]session)}
	if config.OIDC != nil {
		s.idp, err = newProvider(ctx, *config.OIDC, origin, owners)
		if err != nil {
			return nil, err
		}
	}
	return s, nil
}

func cookieValue(r *http.Request, name string) string {
	cs := r.CookiesNamed(name)
	if len(cs) != 1 || len(cs[0].Value) != 43 {
		return ""
	}
	return cs[0].Value
}

func (s *Service) hostOK(r *http.Request) bool {
	return r.Host == s.host || s.host == "127.0.0.1" && (s.secure && r.Host == "127.0.0.1:443" || !s.secure && r.Host == "127.0.0.1:80")
}

// For unsafe requests a missing Origin is not a same-origin assertion.
func (s *Service) sameOrigin(r *http.Request) bool {
	sites := r.Header.Values("Sec-Fetch-Site")
	if len(sites) != 0 && (len(sites) != 1 || sites[0] != "same-origin" && sites[0] != "none") {
		return false
	}
	origins := r.Header.Values("Origin")
	if len(origins) != 0 {
		return len(origins) == 1 && origins[0] == s.origin
	}
	return r.Method == http.MethodGet || r.Method == http.MethodHead
}

// userLocked rechecks expiry after potentially blocking operations.
func (s *Service) userLocked(r *http.Request) (string, bool) {
	key := sha256.Sum256([]byte(cookieValue(r, s.cookie)))
	sess, ok := s.sessions[key]
	if !ok {
		return "", false
	}
	if !time.Now().Before(sess.expires) {
		delete(s.sessions, key)
		return "", false
	}
	return sess.user, true
}

// User returns a native username, never roles or provider claims.
func (s *Service) User(r *http.Request) (string, bool) {
	if !s.hostOK(r) || !s.sameOrigin(r) {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.userLocked(r)
}

func (s *Service) setSession(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: s.cookie, Value: value, Path: "/", Secure: s.secure, HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: age})
}

func (s *Service) issue(w http.ResponseWriter, r *http.Request, user string) bool {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, sha256.Sum256([]byte(cookieValue(r, s.cookie))))
	if len(s.sessions) >= maxSessions {
		for k, sess := range s.sessions {
			if !now.Before(sess.expires) {
				delete(s.sessions, k)
			}
		}
		if len(s.sessions) >= maxSessions {
			return false
		}
	}
	token := randomToken()
	s.sessions[sha256.Sum256([]byte(token))] = session{user, now.Add(time.Duration(s.ttl) * time.Second)}
	s.setSession(w, token, s.ttl)
	return true
}

func (s *Service) revokeLocked(user string) {
	for k, sess := range s.sessions {
		if sess.user == user {
			delete(s.sessions, k)
		}
	}
}

func (s *Service) charge() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if !now.Before(s.window) {
		s.window = now.Add(time.Minute)
		s.attempts = 0
	}
	if s.attempts >= maxAttempts {
		return false
	}
	s.attempts++
	return true
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	policy := "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
	if s.idp != nil {
		policy += " " + s.idp.authOrigin
	}
	h.Set("Content-Security-Policy", policy)
	path, ok := strings.CutPrefix(r.URL.Path, prefix)
	if !ok || r.URL.EscapedPath() != r.URL.Path {
		http.NotFound(w, r)
		return
	}
	callback := path == "callback" && r.Method == "GET" && s.idp != nil
	if !s.hostOK(r) || !callback && !s.sameOrigin(r) {
		http.Error(w, "A same-origin request is required.", 403)
		return
	}
	if !callback && (r.URL.RawQuery != "" || r.URL.ForceQuery) {
		http.Error(w, "Unexpected query parameters.", 400)
		return
	}
	if callback {
		h.Set("Referrer-Policy", "no-referrer")
		s.callback(w, r)
		return
	}
	var allow string
	switch path {
	case "login", "signup":
		allow = "GET, POST"
	case "account", "style.css":
		allow = "GET"
	case "logout", "password", "revoke":
		allow = "POST"
	case "oidc", "callback":
		if s.idp == nil {
			http.NotFound(w, r)
			return
		}
		if path == "oidc" {
			allow = "POST"
		} else {
			allow = "GET"
		}
	default:
		http.NotFound(w, r)
		return
	}
	if r.Method != allow && !(allow == "GET, POST" && (r.Method == "GET" || r.Method == "POST")) {
		h.Set("Allow", allow)
		http.Error(w, "Method not allowed.", 405)
		return
	}
	if r.Method == "GET" {
		if path == "style.css" {
			h.Set("Content-Type", "text/css; charset=utf-8")
			io.WriteString(w, styles)
			return
		}
		user, signedIn := s.User(r)
		if path == "account" && !signedIn {
			http.Redirect(w, r, prefix+"login", 303)
			return
		}
		s.page(w, path, user)
		return
	}
	if !parseForm(w, r) {
		return
	}
	if path == "logout" || path == "revoke" {
		if len(r.PostForm) != 0 {
			http.Error(w, "Unexpected form fields.", 400)
			return
		}
		s.mu.Lock()
		user, ok := s.userLocked(r)
		if ok && path == "revoke" {
			s.revokeLocked(user)
		} else {
			delete(s.sessions, sha256.Sum256([]byte(cookieValue(r, s.cookie))))
		}
		s.mu.Unlock()
		s.setSession(w, "", -1)
		if !ok && path == "revoke" {
			http.Error(w, "Sign in first.", 401)
			return
		}
		http.Redirect(w, r, prefix+"login", 303)
		return
	}
	if !s.charge() {
		h.Set("Retry-After", "60")
		http.Error(w, "Too many sign-in attempts. Try again in a minute.", 429)
		return
	}
	if path == "oidc" {
		if len(r.PostForm) != 0 {
			http.Error(w, "Unexpected form fields.", 400)
			return
		}
		s.startOIDC(w, r)
		return
	}
	s.local(w, r, path)
}

func parseForm(w http.ResponseWriter, r *http.Request) bool {
	ct, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || ct != "application/x-www-form-urlencoded" {
		http.Error(w, "A URL-encoded form is required.", 415)
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxForm)
	if err := r.ParseForm(); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "Form too large.", 413)
		} else {
			http.Error(w, "Invalid form.", 400)
		}
		return false
	}
	return true
}

func (s *Service) local(w http.ResponseWriter, r *http.Request, path string) {
	v := r.PostForm
	fields := []string{"user", "password"}
	if path == "signup" {
		fields = append(fields, "invite")
	} else if path == "password" {
		fields = []string{"current", "password"}
	}
	if len(v) != len(fields) {
		http.Error(w, "Invalid form fields.", 400)
		return
	}
	for _, name := range fields {
		if len(v[name]) != 1 {
			http.Error(w, "Invalid form fields.", 400)
			return
		}
	}
	password, user := v.Get("password"), v.Get("user")
	if path != "login" && (!utf8.ValidString(password) || utf8.RuneCountInString(password) < 12 || len(password) > 1024) {
		http.Error(w, "Choose a password of at least 12 characters and at most 1024 bytes.", 400)
		return
	}
	if path == "password" {
		var ok bool
		if user, ok = s.User(r); !ok {
			http.Error(w, "Sign in first.", 401)
			return
		}
	}
	select {
	case s.hashing <- struct{}{}:
		defer func() { <-s.hashing }()
	default:
		http.Error(w, "Another sign-in is in progress. Try again.", 429)
		return
	}
	owner := s.users[user]
	if owner == "" || len(password) > 1024 {
		if path == "login" && len(password) <= 1024 {
			checkPassword(nil, password)
		}
		http.Error(w, "Credentials were not accepted.", 401)
		return
	}
	err := record(s.directory, owner, func(old []byte) ([]byte, error) {
		switch path {
		case "signup":
			hash := sha256.Sum256([]byte(v.Get("invite")))
			if !bytes.HasPrefix(old, []byte(invited)) || subtle.ConstantTimeCompare(old[len(invited):], hash[:]) != 1 {
				return nil, errDenied
			}
			return newPassword(password), nil
		case "login":
			if !checkPassword(old, password) {
				return nil, errDenied
			}
			return nil, nil
		default:
			if !checkPassword(old, v.Get("current")) {
				return nil, errDenied
			}
			next := newPassword(password)
			s.mu.Lock()
			defer s.mu.Unlock()
			if current, ok := s.userLocked(r); !ok || current != user {
				return nil, errDenied
			}
			s.revokeLocked(user)
			return next, nil
		}
	})
	if errors.Is(err, errDenied) {
		http.Error(w, "Credentials were not accepted.", 401)
		return
	}
	if err != nil {
		http.Error(w, "Account storage is unavailable.", 503)
		return
	}
	if path == "login" {
		if !s.issue(w, r, user) {
			http.Error(w, "Session limit reached. Try again later.", 429)
			return
		}
		http.Redirect(w, r, "/", 303)
		return
	}
	if path == "password" {
		s.setSession(w, "", -1)
	}
	http.Redirect(w, r, prefix+"login", 303)
}
