package preview

import (
	"crypto/sha256"
	"encoding/base64"
	"html/template"
	"io"
	"net/http"
	"strings"
)

// The page has no authority to supply JavaScript. Only this exact, static
// script can run. The revision is a host-generated token, never source text.
const reloadJS = `(function () {
  const version = document.currentScript.dataset.revision;
  async function check() {
    try {
      const reply = await fetch('/_hum/reload', {
        mode: 'same-origin', credentials: 'omit', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer', headers: {'X-Hum-Reload': '1'}
      });
      if (reply.status === 200 && reply.headers.get('X-Hum-Reload') === '1' && await reply.text() !== version) {
        location.reload();
        return;
      }
    } catch {}
    setTimeout(check, 750);
  }
  setTimeout(check, 750);
})();`

var reloadCSP = func() string {
	sum := sha256.Sum256([]byte(reloadJS))
	return strings.Replace(csp, "script-src 'none'", "script-src 'sha256-"+base64.StdEncoding.EncodeToString(sum[:])+"'; connect-src 'self'", 1)
}()

type liveWriter struct {
	http.ResponseWriter
	version string
}

func (w liveWriter) reload() template.HTML {
	w.Header().Set("Content-Security-Policy", reloadCSP)
	return template.HTML(`<script data-revision="` + w.version + `">` + reloadJS + `</script>`)
}

func (s *liveSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if r.URL.Path == "/_hum/reload" {
		// The control request never enters the router, account rate limits,
		// or worker. No credentials, aliases, query data or CORS preflight.
		values := r.Header.Values("X-Hum-Reload")
		if r.Method != "GET" || r.RequestURI != "/_hum/reload" || len(values) != 1 || values[0] != "1" {
			w.WriteHeader(403)
			return
		}
		if _, status := counterFrame(s.host, r); status != 0 {
			w.WriteHeader(status)
			return
		}
		if s.version == "" {
			w.WriteHeader(204)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("X-Hum-Reload", "1")
		io.WriteString(w, s.version)
		return
	}
	// Never auto-reload a response to a form submission or other write.
	if r.Method == "GET" {
		w = liveWriter{w, s.version}
	}
	if s.app != nil {
		s.app.ServeHTTP(w, r)
		return
	}
	if r.Host != s.host || !validTarget(r.RequestURI) || r.URL.IsAbs() {
		w.WriteHeader(403)
		return
	}
	if r.Method != "GET" || !strings.Contains(r.Header.Get("Accept"), "text/html") {
		w.WriteHeader(503)
		return
	}
	title, message := "Checking your changes", "This page will reload when the preview is ready."
	if s.version == "failed" {
		title, message = "Preview paused", "Check the terminal for the error. Save a correction to try again."
	}
	writeReply(w, r.Method, reply{Status: 503, Kind: "html", Title: title, Body: "<main><h1>" + title + "</h1><p>" + message + "</p></main>"}, false)
}
