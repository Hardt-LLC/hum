package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSampleRejectsMisleadingSuccess(t *testing.T) {
	for _, tc := range []struct {
		name, body, mediaType string
		status                int
		close                 bool
	}{
		{"JSON string not number", `"0"`, "application/json", 200, false},
		{"wrong endpoint status", `0`, "application/json", 404, false},
		{"wrong media type", `0`, "text/plain", 200, false},
		{"connection not reused", `0`, "application/json", 200, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.mediaType)
				if tc.close {
					w.Header().Set("Connection", "close")
				}
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			defer s.Close()
			if _, err := sample(s.Listener.Addr().String(), 8, 2); err == nil {
				t.Fatal("invalid workload produced a measurement")
			}
		})
	}
}

func TestTruncatedLastResponse(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", "2")
		io.WriteString(w, "0")
	}))
	defer s.Close()
	if _, err := sample(s.Listener.Addr().String(), 1, 1); err == nil {
		t.Fatal("truncated response counted as complete")
	}
}

func TestSampleAccountsForSocketRollover(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/api/count" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		io.WriteString(w, "0")
	}))
	defer s.Close()
	m, err := sample(s.Listener.Addr().String(), 131, 2)
	if err != nil {
		t.Fatal(err)
	}
	// The two workers issue 66 and 65 GETs. Each must open exactly two sockets.
	if m.Requests != 131 || m.Connections != 4 {
		t.Fatalf("wrong request or socket count: %+v", m)
	}
}
