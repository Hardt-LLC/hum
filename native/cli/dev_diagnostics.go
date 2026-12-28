package main

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
	"sync"
	"sync/atomic"

	"hum/check"
)

type devBuildLog struct{ *check.Log }

func newDevBuildLog() *devBuildLog { return &devBuildLog{check.NewLog("app", "local")} }

func (log *devBuildLog) detail() string {
	f := log.First()
	msg := "Run hum check in this project for the full compiler and test output. Save a source edit to retry."
	if f.Fix != "" {
		msg = f.Fix + " " + msg
	}
	if f.File != "" {
		where := f.File
		if f.Line != 0 {
			where += fmt.Sprintf(":%d", f.Line)
		}
		if f.Column != 0 {
			where += fmt.Sprintf(":%d", f.Column)
		}
		msg = where + "\n" + msg
	}
	return msg
}

// The application can take over the port between requests. Keep the page
// self-contained and allow only its fixed stylesheet, never inline scripts.
const devStyles = `
:root { background: #faf9f5; color: #25241f; font: 100%/1.55 system-ui, sans-serif; }
main { width: min(38rem, 100% - 2rem); margin: clamp(3rem, 12vh, 9rem) auto; overflow-wrap: anywhere; }
header { font-weight: 650; color: #92391e; }
h1 { margin: 1.5rem 0; font: 500 clamp(2.25rem, 7vw, 3.5rem)/1.08 Georgia, serif; letter-spacing: -.04em; }
pre { margin: 0; padding: 1.25rem 0; border-block: 1px solid #ccc9be; white-space: pre-wrap; font: .9375rem/1.65 ui-monospace, monospace; }
p { color: #595851; }`

var devPolicy = sync.OnceValue(func() string {
	digest := sha256.Sum256([]byte(devStyles))
	return "default-src 'none'; style-src 'sha256-" + base64.StdEncoding.EncodeToString(digest[:]) + "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
})

type devPage struct {
	port    string
	message atomic.Pointer[string]
}

func (page *devPage) set(msg string) { page.message.Store(&msg) }

func (page *devPage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", devPolicy())
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	host := r.Host
	valid := host == "127.0.0.1:"+page.port || host == "localhost:"+page.port || page.port == "80" && (host == "127.0.0.1" || host == "localhost")
	origins, sites := r.Header.Values("Origin"), r.Header.Values("Sec-Fetch-Site")
	if !valid || len(origins) > 1 || len(origins) == 1 && origins[0] != "http://"+host || len(sites) > 1 || len(sites) == 1 && sites[0] != "same-origin" && sites[0] != "none" {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" {
		h.Set("Allow", "GET, HEAD")
		http.Error(w, "The development server is not serving the application.", http.StatusServiceUnavailable)
		return
	}
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Retry-After", "2")
	w.WriteHeader(http.StatusServiceUnavailable)
	if r.Method == "GET" {
		fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="2">
<title>Hum development</title><style>%s</style></head>
<body><main><header>Hum development</header><h1>Application unavailable</h1>
<pre>%s</pre><p>This page refreshes every two seconds until a checked build is ready.</p>
</main></body></html>`, devStyles, html.EscapeString(*page.message.Load()))
	}
}
