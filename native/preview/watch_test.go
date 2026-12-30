package preview

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestWatchWaitsForStableSaveAfterSlowShutdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var revision atomic.Uint32
		var touched atomic.Bool
		revision.Store(1)
		scan := func(full bool) ([32]byte, bool, error) {
			id := revision.Load()
			if id == 0 {
				return [32]byte{}, false, errors.New("missing input during save")
			}
			return [32]byte{byte(id)}, !full && touched.Swap(false), nil
		}
		var builds []uint32
		done := make(chan error, 1)
		go func() {
			done <- Watch(ctx, 0, false, scan, func(worker context.Context, _ Starter) error {
				builds = append(builds, revision.Load())
				<-worker.Done()
				if len(builds) == 1 {
					time.Sleep(3 * watchPoll)
				}
				return worker.Err()
			})
		}()
		synctest.Wait()
		save := func(id uint32, wait time.Duration) {
			revision.Store(id)
			touched.Store(true)
			time.Sleep(wait)
			synctest.Wait()
		}
		// A tick queued while the old worker drains is not a quiet period.
		save(2, 4*watchPoll+watchPoll/2)
		save(3, watchPoll)
		save(3, watchPoll) // replaced twice between scans, same content
		save(4, 2*watchPoll)

		save(5, watchPoll)
		save(0, 2*watchPoll)
		save(5, 2*watchPoll)
		save(6, watchPoll)
		cancel()
		if err := <-done; err != nil || !slices.Equal(builds, []uint32{1, 4, 5}) {
			t.Fatalf("expected only stable revisions 1, 4 and 5, got %v, %v", builds, err)
		}
	})
}

// An edit during the private probes can change the inputs or even restore the
// original files after compiling a different snapshot. Neither can go live.
func TestWatchRejectsSupersededHandoff(t *testing.T) {
	for _, tc := range []struct {
		name         string
		built, final byte
	}{
		{"edit during checks", 1, 2},
		{"edit then revert during checks", 2, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			first := true
			scan := func(full bool) ([32]byte, bool, error) {
				if !full || first {
					if full {
						first = false
					}
					return [32]byte{1}, false, nil
				}
				return [32]byte{tc.final}, false, nil
			}
			var handoff error
			err := Watch(ctx, 0, false, scan, func(ctx context.Context, s Starter) error {
				defer cancel()
				release, err := s.attach(ctx, [32]byte{tc.built}, func(string) http.Handler { return http.NotFoundHandler() })
				if err == nil {
					release()
				}
				handoff = err
				return err
			})
			if err != nil || !errors.Is(handoff, errSuperseded) {
				t.Fatalf("stale handoff: %v; watcher: %v", handoff, err)
			}
		})
	}
}

func TestWatchNotifiesOpenPagesWithoutBlockingPublication(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := newLiveSite()
		s.host = "127.0.0.1:4317"
		web := protectHTTP(s)
		poll := func(ctx context.Context, version string) <-chan *httptest.ResponseRecorder {
			r := httptest.NewRequestWithContext(ctx, "GET", "/_hum/reload", nil)
			r.Host = s.host
			r.Header.Set("X-Hum-Reload", "1")
			r.Header.Set("X-Hum-Revision", version)
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				w := httptest.NewRecorder()
				web.ServeHTTP(w, r)
				done <- w
			}()
			synctest.Wait()
			return done
		}
		expect := func(done <-chan *httptest.ResponseRecorder, code int, body string) {
			t.Helper()
			synctest.Wait()
			select {
			case w := <-done:
				if w.Code != code || w.Body.String() != body || w.Header().Get("X-Hum-Reload") != "1" {
					t.Fatalf("unexpected reload response: %d %q %v", w.Code, w.Body.String(), w.Header())
				}
			default:
				t.Fatalf("still waiting for %d %q", code, body)
			}
		}

		ctx := context.Background()
		s.set(http.NotFoundHandler(), "first")
		open := poll(ctx, "first")
		s.set(nil, "")
		checking := poll(ctx, "checking")
		if len(open) != 0 || len(checking) != 0 {
			t.Fatal("notified a page before the checks finished")
		}
		s.set(nil, "failed")
		expect(open, 200, "failed")
		expect(checking, 200, "failed")
		retry := poll(ctx, "failed")
		s.set(nil, "")
		s.set(http.NotFoundHandler(), "second")
		expect(retry, 200, "second")
		// Publication can beat the request from a just-loaded page.
		expect(poll(ctx, "first"), 200, "second")

		client, disconnect := context.WithCancel(ctx)
		gone := poll(client, "second")
		for i := 1; i < cap(s.waiters); i++ {
			poll(ctx, "second")
		}
		extra := poll(ctx, "second")
		if len(extra) == 0 {
			t.Fatal("extra tab held another connection")
		}
		if w := <-extra; w.Code != 204 || w.Header().Get("X-Hum-Reload") != "" {
			t.Fatal("extra tab was not told to back off")
		}
		expect(poll(ctx, "stale"), 200, "second")
		disconnect()
		synctest.Wait()
		if len(gone) == 0 {
			t.Fatal("disconnected page still occupies a connection")
		}
		idle := poll(ctx, "second")
		if len(idle) != 0 {
			t.Fatal("new page could not take the vacated slot")
		}
		time.Sleep(30 * time.Second)
		expect(idle, 204, "")
	})
}

func TestWatchRefreshOnlyOnDevelopmentHTML(t *testing.T) {
	const host = "127.0.0.1:4317"
	page := protectHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/data" {
			writeReply(w, r.Method, reply{Status: 200, Kind: "json", Body: `{"count":3}`}, false)
			return
		}
		writeReply(w, r.Method, reply{Status: 200, Kind: "html", Body: "<p>checked</p>"}, false)
	}))
	s := newLiveSite()
	s.host = host
	s.set(page, "revisionA")
	for _, tc := range []struct {
		name, method, path string
		handler            http.Handler
		live               bool
	}{
		{"development page", "GET", "/", s, true},
		{"never resubmit a form", "POST", "/", s, false},
		{"API reply", "GET", "/data", s, false},
		{"ordinary preview", "GET", "/", page, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, nil)
			r.Host = host
			w := httptest.NewRecorder()
			tc.handler.ServeHTTP(w, r)
			if w.Code != 200 || w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
				t.Fatalf("incorrect HTTP framing: %d %v", w.Code, w.Header())
			}
			if tc.path == "/data" && w.Body.String() != `{"count":3}` {
				t.Fatalf("changed API response: %q", w.Body.String())
			}
			checkReloadPage(t, w, tc.live)
		})
	}
}

func checkReloadPage(t *testing.T, w *httptest.ResponseRecorder, live bool) {
	t.Helper()
	policy := w.Header().Get("Content-Security-Policy")
	_, tag, ok := strings.Cut(w.Body.String(), "<script")
	if !live {
		if ok || !strings.Contains(policy, "script-src 'none'") {
			t.Fatal("introduced script execution outside the development GET page")
		}
		return
	}
	_, body, start := strings.Cut(tag, ">")
	script, _, end := strings.Cut(body, "</script>")
	digest := sha256.Sum256([]byte(script))
	if !ok || !start || !end || !strings.Contains(policy, "script-src 'sha256-"+base64.StdEncoding.EncodeToString(digest[:])+"';") ||
		!strings.Contains(policy, "connect-src 'self'") || !strings.Contains(policy, "frame-ancestors 'none'") || strings.Contains(policy, "unsafe-inline") {
		t.Fatalf("reload script not confined to its exact hash: %s", policy)
	}
}

func TestWatchBlocksOldAppAndProtectsGeneration(t *testing.T) {
	const host = "hum-4317.localhost:4317"
	s := newLiveSite()
	s.host = host
	web := protectHTTP(s)
	request := func(method, path string, headers http.Header) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Host = host
		r.Header.Set("Accept", "text/html")
		for key, values := range headers {
			if key == "Host" {
				r.Host = values[0]
			} else {
				r.Header[key] = values
			}
		}
		w := httptest.NewRecorder()
		web.ServeHTTP(w, r)
		return w
	}
	const endpoint = "/_hum/reload"
	control := http.Header{"X-Hum-Reload": {"1"}}
	inbox := NewAccounts(host).Protect(http.NotFoundHandler())
	s.set(inbox, "revisionA")
	if w := request("GET", "/_hum/session?signup", nil); w.Code != 200 || !strings.Contains(w.Body.String(), "Create account") {
		t.Fatalf("expected account form, got %d", w.Code)
	} else {
		checkReloadPage(t, w, true)
	}
	for _, h := range []http.Header{
		{"Host": {"elsewhere.example"}}, {"Origin": {"https://elsewhere.example"}},
		{"Sec-Fetch-Site": {"same-site"}}, {"Cookie": {"hum=session"}}, {"Authorization": {"Bearer sample"}},
		{"Access-Control-Request-Method": {"GET"}}, {"X-Hum-Reload": {"1", "1"}}, {"X-Hum-Reload": {""}},
		{"X-Hum-Revision": {"revisionA", "revisionB"}}, {"X-Hum-Revision": {""}},
	} {
		if len(h.Values("X-Hum-Reload")) == 0 {
			h.Set("X-Hum-Reload", "1")
		}
		if w := request("GET", endpoint, h); w.Code < 400 || strings.Contains(w.Body.String(), "revisionA") {
			t.Fatalf("unsafe revision read: %v: %d", h, w.Code)
		}
	}
	for _, path := range []string{endpoint, endpoint + "?x", "/_hum/%72eload"} {
		if w := request("GET", path, nil); w.Code < 400 || strings.Contains(w.Body.String(), "revisionA") {
			t.Errorf("ordinary request reached reload control: %s", path)
		}
	}
	if w := request("GET", endpoint, control); w.Code != 200 || w.Body.String() != "revisionA" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing ready signal: %d %q", w.Code, w.Body.String())
	}
	s.set(nil, "")
	if w := request("GET", endpoint, control); w.Code != 204 || w.Body.Len() != 0 {
		t.Fatal("announced an unchecked revision")
	}
	for _, state := range []string{"", "failed"} {
		s.set(nil, state)
		w := request("GET", "/_hum/session?signup", nil)
		if w.Code != 503 || strings.Contains(w.Body.String(), "Create account") {
			t.Fatal("old app still reachable")
		}
		checkReloadPage(t, w, true)
		if w := request("POST", "/", nil); w.Code != 503 || strings.Contains(w.Body.String(), "<script") {
			t.Fatal("write was not blocked safely")
		}
	}
	s.set(inbox, "revisionB")
	if w := request("GET", endpoint, control); w.Body.String() != "revisionB" {
		t.Fatal("missing recovery signal")
	}
}
