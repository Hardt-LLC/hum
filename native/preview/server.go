package preview

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"html"
	"html/template"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

const csp = "default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

var wireField = strings.NewReplacer("%", "%25", "\t", "%09", "\r", "%0D", "\n", "%0A")

// Preserve the original request target. Neither URL normalization nor a
// supplied HTTP identity header is part of the Rattle wire protocol.
func input(r *http.Request) (string, string, int) {
	if len(r.RequestURI) > 4096 {
		return "", "", 414
	}
	if !validTarget(r.RequestURI) || r.URL.IsAbs() {
		return "", "", 400
	}
	switch r.Method {
	case "GET", "HEAD", "OPTIONS":
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			return "", "", 400
		}
	case "POST", "PATCH", "PUT", "DELETE":
	default:
		return "", "", 405
	}
	if enc := r.Header.Values("Content-Encoding"); len(enc) > 1 || len(enc) == 1 && !strings.EqualFold(enc[0], "identity") {
		return "", "", 415
	}
	var typ string
	if fields := r.Header.Values("Content-Type"); len(fields) != 0 {
		t, params, err := mime.ParseMediaType(fields[0])
		charset, ok := params["charset"]
		if len(fields) != 1 || err != nil || ok && !strings.EqualFold(charset, "utf-8") && !strings.EqualFold(charset, "utf8") {
			return "", "", 415
		}
		switch t {
		case "text/plain", "application/json", "application/x-www-form-urlencoded":
			typ = t
		default:
			return "", "", 415
		}
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, 65537))
	if len(b) > 65536 {
		return "", "", 413
	}
	if len(b) != 0 && typ == "" {
		return "", "", 415
	}
	body := string(b)
	if err != nil || !utf8.ValidString(body) || strings.IndexByte(body, 0) != -1 {
		return "", "", 400
	}
	return typ, body, 0
}

func stylesheet(pkg string) ([]byte, error) {
	f, err := os.OpenFile(filepath.Join(pkg, "app.css"), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > 1<<20 {
		return nil, errWorker
	}
	data, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil || int64(len(data)) != st.Size() {
		return nil, errWorker
	}
	return data, nil
}

// Only the private preflight can mark a write as a trial. A request header,
// cookie or form field can neither set the workspace nor suppress a commit.
type observation struct {
	team           int64
	route, verdict string
}
type observationKey struct{}

func (e *engine) handler(host string, css []byte) http.Handler {
	slot := make(chan struct{}, 1)
	app := NewAccounts(host).Protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		typ, body, status := input(r)
		if status != 0 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		if r.URL.Path == "/app.css" && (r.Method == "GET" || r.Method == "HEAD") {
			w.Header().Set("Content-Type", "text/css; charset=utf-8")
			w.Write(css)
			return
		}
		select {
		case slot <- struct{}{}:
			defer func() { <-slot }()
		case <-r.Context().Done():
			return
		case <-e.ctx.Done():
			w.WriteHeader(503)
			return
		}
		user := Principal(r)
		if user == "" {
			w.WriteHeader(401)
			return
		}
		obs, _ := r.Context().Value(observationKey{}).(*observation)
		var team int64
		if obs != nil {
			team = obs.team
		}
		var trace [16]byte
		rand.Read(trace[:])
		id := hex.EncodeToString(trace[:])
		line := "@preview\t" + id + "\t" + r.Method + "\t" + wireField.Replace(r.RequestURI) + "\t" + wireField.Replace(user) + "\t" + typ + "\t" + wireField.Replace(body) + "\tsession\ttrace=" + id + "\n"
		read := r.Method == "GET" || r.Method == "HEAD" || r.Method == "OPTIONS"
		rep, verdict, err := e.request([]byte(line), id, read, team)
		if err != nil {
			e.cancel()
			http.Error(w, "Preview stopped", 503)
			return
		}
		if obs != nil {
			obs.route, obs.verdict = rep.Route, verdict
		}
		w.Header().Set("X-Request-ID", id)
		writeReply(w, r.Method, rep, true)
	}))
	return protectHTTP(app)
}

// Only a development GET writer can opt in. Preview probes, account writes
// and production responses retain the script-free policy.
func reloadTag(w http.ResponseWriter) template.HTML {
	if live, ok := w.(interface{ reload() template.HTML }); ok {
		return live.reload()
	}
	return ""
}

func writeReply(w http.ResponseWriter, method string, rep reply, stylesheet bool) {
	if rep.Allow != "" {
		w.Header().Set("Allow", rep.Allow)
	}
	var prefix, suffix string
	switch rep.Kind {
	case "html":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		var css string
		if stylesheet {
			css = `<link rel="stylesheet" href="/app.css">`
		}
		prefix = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>` + html.EscapeString(rep.Title) + `</title>` + css + string(reloadTag(w)) + `</head><body><div id="hum-root">`
		suffix = `</div></body></html>`
	case "json":
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
	case "text":
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	case "redirect":
		w.Header().Set("Location", rep.Location)
		rep.Body = ""
	case "empty":
		rep.Body = ""
	}
	if rep.Status == 204 || rep.Status == 304 {
		w.WriteHeader(rep.Status)
		return
	}
	if rep.Status == 205 {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(rep.Status)
		return
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(prefix)+len(rep.Body)+len(suffix)))
	w.WriteHeader(rep.Status)
	if method != "HEAD" {
		if prefix != "" {
			io.WriteString(w, prefix)
		}
		io.WriteString(w, rep.Body)
		if suffix != "" {
			io.WriteString(w, suffix)
		}
	}
}

func protectHTTP(app http.Handler) http.Handler {
	admission := make(chan struct{}, 32)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", csp)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "DENY")
		select {
		case admission <- struct{}{}:
			defer func() { <-admission }()
		default:
			w.WriteHeader(503)
			return
		}
		app.ServeHTTP(w, r)
	})
}

// No TCP port exists until every check passes. Route evidence belongs to this
// one request, not to a global last-response record or an app-supplied header.
func probe(handler http.Handler, host string) Probe {
	return func(method, path, cookie, contentType, body string, html bool, team int64) (ProbeResult, error) {
		obs := &observation{team: team}
		ctx := context.WithValue(context.Background(), observationKey{}, obs)
		r, err := http.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
		if err != nil || r.URL.Host != "" || r.URL.IsAbs() {
			return ProbeResult{}, errWorker
		}
		r.Host, r.RequestURI, r.RemoteAddr = host, path, "127.0.0.1:1"
		r.Header.Set("Origin", "http://"+host)
		if cookie != "" {
			r.Header.Set("Cookie", cookie)
		}
		if contentType != "" {
			r.Header.Set("Content-Type", contentType)
		}
		if html {
			r.Header.Set("Accept", "text/html")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return ProbeResult{Status: w.Code, Header: w.Header(), Body: w.Body.String(), Route: obs.route, Trial: obs.verdict}, nil
	}
}
