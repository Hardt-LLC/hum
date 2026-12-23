package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
)

// Bazel output can contain source excerpts, command lines and environment
// values. Export only a validated project location and fixed diagnostic hints,
// never the raw stream (including in the terminal). hum check is the explicit
// opt-in to full compiler output. Never open a path reported by the compiler.
var devLocation = regexp.MustCompile(`(?:^|[/[:space:]])((?:app|lib)/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:rt|rs|antt|bzl)|BUILD(?:\.bazel)?):[1-9][0-9]{0,8}(?::[1-9][0-9]{0,8})?)(?:$|[[:space:]:])`)

type devBuildLog struct {
	line                          []byte
	overflow                      bool
	location, bazelLocation, hint string
}

func (log *devBuildLog) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if len(part) > 4096-len(log.line) {
			log.overflow = true
		}
		if !log.overflow {
			log.line = append(log.line, part...)
		}
		if !newline {
			break
		}
		log.endLine()
		p = rest
	}
	return n, nil
}

func (log *devBuildLog) endLine() {
	if !log.overflow {
		line := strings.TrimSpace(string(log.line))
		if log.location == "" && strings.HasPrefix(line, "-->") {
			if m := devLocation.FindStringSubmatch(line); len(m) > 0 {
				log.location = m[1]
			}
		} else if log.bazelLocation == "" && strings.HasPrefix(line, "ERROR:") {
			if m := devLocation.FindStringSubmatch(line); len(m) > 0 {
				log.bazelLocation = m[1]
			}
		}
		if log.hint == "" && strings.HasPrefix(line, "error:") {
			switch {
			case strings.Contains(line, "moved"), strings.Contains(line, "borrow"):
				log.hint = "Check ownership and borrowing at the reported use."
			case strings.Contains(line, "expected"), strings.Contains(line, "delimiter"):
				log.hint = "Check the marked expression and preceding declaration against the compiler's expected form."
			case strings.Contains(line, "in scope"), strings.Contains(line, "unresolved import"):
				log.hint = "Check the name, imports and BUILD.bazel dependencies."
			case strings.Contains(line, "proof"), strings.Contains(line, "precondition"):
				log.hint = "Check the function contract, its callers and the indicated proof."
			}
		}
	}
	log.line = log.line[:0]
	log.overflow = false
}

func (log *devBuildLog) detail() string {
	log.endLine()
	msg := "Run hum check in this project for the full compiler and test output. Save a source edit to retry."
	if log.hint != "" {
		msg = log.hint + " " + msg
	}
	if log.location != "" {
		msg = log.location + "\n" + msg
	} else if log.bazelLocation != "" {
		msg = log.bazelLocation + "\n" + msg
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
