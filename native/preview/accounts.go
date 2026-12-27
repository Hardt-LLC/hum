package preview

import (
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const accountEndpoint = "/_hum/session"
const maxAccountBody = 2048

var (
	accountUsername = regexp.MustCompile(`^[a-z][a-z0-9_-]{2,31}$`)
	accountFormType = regexp.MustCompile(`(?i)^application/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-?8|"utf-?8"))?$`)
)

func accountError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{message})
}

func accountRedirect(w http.ResponseWriter, location string) {
	w.Header().Set("Location", location)
	w.WriteHeader(http.StatusSeeOther)
}

func accountCookie(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: "hum", Value: value, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: age})
}

// Scan all cookie fields, including malformed duplicates that CookiesNamed
// silently skips. Never let the order or validity of two session cookies pick
// the identity of a request. An unrelated cookie is not an identity.
func (a *Accounts) binding(r *http.Request) (accountBinding, accountSession, bool) {
	b := accountBinding{store: a}
	found, value := false, ""
	for _, header := range r.Header.Values("Cookie") {
		for field := range strings.SplitSeq(header, ";") {
			v, match := strings.CutPrefix(strings.TrimSpace(field), "hum=")
			if !match {
				continue
			}
			if found {
				return b, accountSession{}, false
			}
			found, value = true, v
		}
	}
	if len(value) != 43 {
		return b, accountSession{}, true
	}
	b.key = sha256.Sum256([]byte(value))
	return b, b.current(), true
}

// Protect enforces the loopback HTTP trust boundary before serving account
// forms or admitting a request to the preview. The next handler must serve
// /app.css as a public stylesheet and validate its application input itself.
func (a *Accounts) Protect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		deny := func() { accountError(w, 403, "Request not permitted.") }
		alias := r.Host == a.loopback
		if (!alias && r.Host != a.host) || len(r.Header.Values("Host")) != 0 {
			deny()
			return
		}
		if len(r.RequestURI) > 4096 {
			accountError(w, 414, "Request target is too long.")
			return
		}
		if !strings.HasPrefix(r.RequestURI, "/") || strings.HasPrefix(r.RequestURI, "//") || strings.ContainsAny(r.RequestURI, `#\`) {
			accountError(w, 400, "Invalid request target.")
			return
		}
		for i := range len(r.RequestURI) {
			if c := r.RequestURI[i]; c < 0x21 || c > 0x7e {
				accountError(w, 400, "Invalid request target.")
				return
			}
		}
		safe := r.Method == "GET" || r.Method == "HEAD" || r.Method == "OPTIONS"
		origin := r.Header.Values("Origin")
		if len(origin) == 0 && (!safe || len(r.Header.Values("Upgrade")) > 0) ||
			len(origin) != 0 && (len(origin) != 1 || origin[0] != "http://"+r.Host) {
			deny()
			return
		}
		site := r.Header.Values("Sec-Fetch-Site")
		if len(site) != 0 && (len(site) != 1 || (site[0] != "same-origin" && site[0] != "same-site" && site[0] != "none")) ||
			len(r.Header.Values("Access-Control-Request-Method")) != 0 || len(r.Header.Values("Access-Control-Request-Headers")) != 0 || len(r.Header.Values("Access-Control-Request-Private-Network")) != 0 {
			deny()
			return
		}
		if len(r.TransferEncoding) != 0 && (len(r.TransferEncoding) != 1 || !strings.EqualFold(r.TransferEncoding[0], "chunked")) {
			accountError(w, 415, "Unsupported body type or encoding.")
			return
		}
		if safe && (r.ContentLength != 0 || len(r.TransferEncoding) != 0) {
			accountError(w, 400, "This method requires an empty body.")
			return
		}
		encoding := r.Header.Values("Content-Encoding")
		if len(encoding) != 0 && (len(encoding) != 1 || !strings.EqualFold(encoding[0], "identity")) {
			accountError(w, 415, "Unsupported body type or encoding.")
			return
		}
		path := r.URL.EscapedPath()
		account := path == accountEndpoint
		html := strings.Contains(r.Header.Get("Accept"), "text/html")
		htmlGET := r.Method == "GET" && html && r.URL.Path != "/api" && !strings.HasPrefix(r.URL.Path, "/api/")
		auth := len(r.Header.Values("Authorization")) != 0
		var b accountBinding
		var user accountSession
		unambiguous := true
		if !alias && !auth {
			b, user, unambiguous = a.binding(r)
		}
		bucket := "" // Credential failures and the account endpoint share the transport quota.
		if !account {
			bucket = user.principal
		}
		if retry := a.requestRetry(bucket); retry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int((retry+time.Second-1)/time.Second)))
			accountError(w, 429, "Too many requests. Try again later.")
			return
		}
		if auth || !unambiguous {
			accountError(w, 401, "Authentication required.")
			return
		}
		if alias {
			if account && !safe {
				deny()
			} else if htmlGET {
				accountRedirect(w, "http://"+a.host+accountEndpoint)
			} else {
				accountError(w, 401, "Authentication required.")
			}
			return
		}
		if account {
			a.serveAccount(w, r, b, user, html)
			return
		}
		if path == "/app.css" && r.Method == "GET" {
			next.ServeHTTP(w, r)
			return
		}
		if user.principal == "" {
			if htmlGET {
				accountRedirect(w, accountEndpoint)
			} else {
				accountError(w, 401, "Authentication required.")
			}
			return
		}
		next.ServeHTTP(w, b.request(r))
	})
}

func (a *Accounts) serveAccount(w http.ResponseWriter, r *http.Request, b accountBinding, current accountSession, html bool) {
	switch r.Method {
	case "GET", "HEAD":
		if r.Method == "GET" && (html || r.URL.RawQuery == "signup") {
			page := "login"
			if current.principal != "" {
				page = "account"
			} else if r.URL.RawQuery == "signup" {
				page = "signup"
			}
			renderAccount(w, 200, page, current.username, "")
		} else if current.principal == "" {
			accountError(w, 401, "Authentication required.")
		} else {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			if r.Method == "GET" {
				json.NewEncoder(w).Encode(struct {
					User string `json:"user"`
				}{current.username})
			}
		}
		return
	case "DELETE":
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			accountError(w, 400, "Unexpected session input.")
			return
		}
	case "POST":
		types := r.Header.Values("Content-Type")
		if len(types) != 1 || !accountFormType.MatchString(strings.TrimSpace(types[0])) {
			accountError(w, 415, "Expected a URL-encoded form.")
			return
		}
		if r.ContentLength > maxAccountBody {
			accountError(w, 413, "Form is too large.")
			return
		}
		select {
		case a.forms <- struct{}{}:
			defer func() { <-a.forms }()
		default:
			accountError(w, 503, "Account service busy.")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxAccountBody)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			if _, tooBig := err.(*http.MaxBytesError); tooBig {
				accountError(w, 413, "Form is too large.")
			} else {
				accountError(w, 400, "Invalid form body.")
			}
			return
		}
		if string(body) != "logout=1" {
			a.submitAccount(w, string(body), html, b, current.principal != "")
			return
		}
	default:
		w.Header().Set("Allow", "GET, HEAD, POST, DELETE")
		accountError(w, 405, "Method not allowed.")
		return
	}
	if current.principal == "" || !b.revoke() {
		accountError(w, 401, "Authentication required.")
		return
	}
	accountCookie(w, "", -1)
	if r.Method == "POST" {
		accountRedirect(w, accountEndpoint)
	} else {
		w.WriteHeader(204)
	}
}

// Accept exactly three literal field names, each once, and strictly decode
// UTF-8 values. ParseForm would also include query data; credentials must
// never be accepted via a URL, including when its POST body omits a field.
func accountCredentials(body string) (action, username, password string, ok bool) {
	for field := range strings.SplitSeq(body, "&") {
		name, raw, eq := strings.Cut(field, "=")
		if !eq || raw == "" {
			return "", "", "", false
		}
		value, err := url.QueryUnescape(raw)
		if err != nil || !utf8.ValidString(value) {
			return "", "", "", false
		}
		switch {
		case name == "action" && action == "":
			action = value
		case name == "username" && username == "":
			username = value
		case name == "password" && password == "":
			password = value
		default:
			return "", "", "", false
		}
	}
	return action, username, password, (action == "signup" || action == "login") && username != "" && password != ""
}

func (a *Accounts) submitAccount(w http.ResponseWriter, body string, html bool, b accountBinding, replace bool) {
	action, username, password, ok := accountCredentials(body)
	var failure accountFailure
	if !ok {
		action = "login"
		failure = accountFailure{422, "Check the form fields and try again."}
	} else if n := utf8.RuneCountInString(password); !accountUsername.MatchString(username) || n < 12 || n > 128 || strings.IndexByte(password, 0) >= 0 {
		failure = accountFailure{422, "Use a valid username and a password of 12 to 128 characters."}
	} else {
		var value string
		value, failure = a.authenticate(action, username, password, b, replace)
		if failure.status == 0 {
			accountCookie(w, value, int(accountLifetime/time.Second))
			accountRedirect(w, "/")
			return
		}
		if failure == accountBusy {
			w.Header().Set("Retry-After", "60")
		}
	}
	if html {
		renderAccount(w, failure.status, action, "", failure.message)
	} else {
		accountError(w, failure.status, failure.message)
	}
}
