package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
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
	if m.Requests != 131 || m.Connections != 4 || m.FirstP95 <= 0 || m.ReuseP95 <= 0 {
		t.Fatalf("wrong request or socket count: %+v", m)
	}
}

func TestLatencyUsesEachWorkersSocketBoundaries(t *testing.T) {
	latency := make([]time.Duration, 131)
	for i := range latency {
		latency[i] = 2 * time.Microsecond
	}
	// Worker 2 starts immediately after worker 1's one-request last socket.
	for _, i := range []int{0, 64, 65, 129} {
		latency[i] = time.Duration(100+i) * time.Microsecond
	}
	m := summarize(latency, 2, 4, 1)
	if m.FirstP95 != 229 || m.ReuseP95 != 2 || m.P95 != 2 || m.P99 != 165 {
		t.Fatalf("incorrect first, reused or combined percentile: %+v", m)
	}
	ready := summarize([]time.Duration{time.Microsecond}, 1, 1, 1)
	if ready.FirstP95 != 1 || ready.ReuseP95 != 0 {
		t.Fatalf("one-shot probe has no reused requests: %+v", ready)
	}
}
