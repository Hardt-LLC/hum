package preview

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCounterRejectsUntrustedHTTP(t *testing.T) {
	const host = "127.0.0.1:4317"
	const origin = "http://" + host
	for _, tc := range []struct {
		name, method, host, target string
		headers                    http.Header
		status                     int
	}{
		{"other port", "GET", "127.0.0.1:4318", "/", nil, 403},
		{"localhost alias", "GET", "localhost:4317", "/", nil, 403},
		{"absolute target", "GET", host, origin + "/", nil, 400},
		{"cross-origin read", "GET", host, "/", http.Header{"Origin": {"http://example.test"}}, 403},
		{"missing write origin", "POST", host, "/api/count", nil, 403},
		{"duplicate write origin", "POST", host, "/api/count", http.Header{"Origin": {origin, origin}}, 403},
		{"sibling site", "GET", host, "/", http.Header{"Sec-Fetch-Site": {"same-site"}}, 403},
		{"cross-origin preflight", "OPTIONS", host, "/api/count", http.Header{"Access-Control-Request-Method": {"POST"}}, 403},
		{"bearer", "GET", host, "/api/session", http.Header{"Authorization": {"Bearer credential"}}, 401},
		{"empty authorization", "GET", host, "/", http.Header{"Authorization": {""}}, 401},
		{"cookie", "POST", host, "/api/count", http.Header{"Origin": {origin}, "Cookie": {"hum=credential"}}, 401},
		{"proxy credential", "GET", host, "/", http.Header{"Proxy-Authorization": {"Basic credential"}}, 401},
		{"upgrade", "GET", host, "/api/count", http.Header{"Upgrade": {"websocket"}}, 400},
		{"internal upload", "POST", host, "/api/files", http.Header{"Origin": {origin}, "Content-Type": {"hum/upload"}}, 415},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.target, nil)
			r.Host, r.Header = tc.host, tc.headers
			if frame, status := counterFrame(host, r); status != tc.status || frame != nil {
				t.Fatalf("got status %d, frame present: %t", status, frame != nil)
			}
		})
	}
}

func TestCounterFramesAreAnonymousAndLineBounded(t *testing.T) {
	const host = "127.0.0.1:4317"
	for _, tc := range []struct{ method, target, media, body, want string }{
		{"HEAD", "/api/count", "", "", "HEAD\t/api/count\t\t\t\n"},
		{"OPTIONS", "/api/files", "", "", "OPTIONS\t/api/files\t\t\t\n"},
		{"POST", "/api/count", "application/x-www-form-urlencoded", "", "POST\t/api/count\t\tapplication/x-www-form-urlencoded\t\n"},
		{"POST", "/api/count?q=%09", "text/plain", "raw%\troles=operator\r\nGET", "POST\t/api/count?q=%2509\t\ttext/plain\traw%25%09roles=operator%0D%0AGET\n"},
	} {
		r := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
		r.Host = host
		r.Header.Set("X-Hum-User", "operator")
		r.Header.Set("X-Hum-Roles", "operator")
		if tc.media != "" {
			r.Header.Set("Origin", "http://"+host)
			r.Header.Set("Content-Type", tc.media)
		}
		if frame, status := counterFrame(host, r); status != 0 || string(frame) != tc.want {
			t.Errorf("%s %s: status %d, frame %q", tc.method, tc.target, status, frame)
		}
	}
}
