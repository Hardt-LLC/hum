package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// External listener fixture, including two independently checked native accounts.
type replica struct {
	port                                                                             int
	unavailable, otherDatabase, wrongReader, wrongOwner, openDeployment, denyMetrics atomic.Bool
	writes                                                                           atomic.Int32
	probes                                                                           atomic.Int32
}

func appReplica(t *testing.T, name string, write func()) *replica {
	t.Helper()
	return replicaWithProbe(t, name, write, nil)
}

func replicaWithProbe(t *testing.T, name string, write, ready func()) *replica {
	t.Helper()
	p := new(replica)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/edge/") {
			p.probes.Add(1)
		}
		if r.URL.Path == "/edge/deployment" && p.openDeployment.Load() {
			fmt.Fprint(w, "oncall.test-1")
			return
		}
		user := ""
		switch r.Header.Get("Authorization") {
		case "Bearer " + strings.Repeat("a", 64):
			user = "operator"
		case "Bearer " + strings.Repeat("b", 64):
			user = "reader"
		default:
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/edge/ready":
			if ready != nil {
				ready()
			}
			if p.unavailable.Load() {
				w.WriteHeader(503)
			} else {
				w.WriteHeader(204)
			}
		case "/edge/deployment":
			if p.otherDatabase.Load() {
				fmt.Fprint(w, "unrelated")
			} else {
				fmt.Fprint(w, "oncall.test-1")
			}
		case "/edge/subject":
			if user == "operator" {
				fmt.Fprint(w, "171bdf0b95bd2b9630f653f908d6753a58300f8248e102dc477e768801dfd227")
			} else if p.wrongOwner.Load() {
				fmt.Fprint(w, strings.Repeat("f", 64))
			} else {
				fmt.Fprint(w, "f3e23c58c486758fb940222eab0316861b1ad30139ab457710d2d0882e6f154f")
			}
		case "/edge/identity":
			if user == "reader" && p.wrongReader.Load() {
				user = "reassigned"
			}
			fmt.Fprint(w, user)
		case "/edge/metrics":
			if user != "operator" || p.denyMetrics.Load() {
				w.WriteHeader(403)
			} else {
				w.WriteHeader(204)
			}
		default:
			if r.Method == "POST" {
				p.writes.Add(1)
				if write != nil {
					write()
				}
			}
			fmt.Fprint(w, name)
		}
	}))
	t.Cleanup(s.Close)
	p.port = s.Listener.Addr().(*net.TCPAddr).Port
	return p
}
func pairConfig(t *testing.T, a, b *replica) config {
	t.Helper()
	c := edgeConfig(t, a.port)
	c.Failover = &failoverConfig{StandbyPort: b.port, DeploymentID: "oncall.test-1"}
	f, err := os.OpenFile(c.KeyFile, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = fmt.Fprintln(f, "reader - "+strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	return c
}
func TestFailoverRequiresTwoEquivalentListenersAtStartup(t *testing.T) {
	a, b := appReplica(t, "a", nil), appReplica(t, "b", nil)
	c := pairConfig(t, a, b)
	mustReject := func() {
		t.Helper()
		if _, err := newGateway(context.Background(), c); err == nil {
			t.Fatal("started an unsafe failover pair")
		}
	}
	a.otherDatabase.Store(true)
	mustReject()
	a.otherDatabase.Store(false)
	b.openDeployment.Store(true)
	mustReject()
	b.openDeployment.Store(false)
	b.wrongReader.Store(true)
	mustReject()
	b.wrongReader.Store(false)
	b.wrongOwner.Store(true)
	mustReject()
	b.wrongOwner.Store(false)
	c.Failover.StandbyPort = c.BackendPort
	mustReject()
	c.Failover.StandbyPort = c.Port
	mustReject()
}
func TestManualCutoverRequiresStableSubjects(t *testing.T) {
	a, b := appReplica(t, "primary", nil), appReplica(t, "candidate", nil)
	c := pairConfig(t, a, b)
	c.Failover = nil
	ctx := context.Background()
	a.wrongOwner.Store(true)
	if _, err := newGateway(ctx, c); err == nil {
		t.Fatal("manual startup accepted a changed subject")
	}
	a.wrongOwner.Store(false)
	g, err := newGateway(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	b.wrongOwner.Store(true)
	if err := g.switchTo(ctx, b.port); err == nil || g.snapshot().Port != a.port {
		t.Fatal("manual switch accepted a changed subject")
	}
}

func TestAutomaticReadinessAndRecoveryGate(t *testing.T) {
	for _, failures := range []int{1, 2} {
		t.Run(fmt.Sprint(failures), func(t *testing.T) {
			a, b := appReplica(t, "primary", nil), appReplica(t, "standby", nil)
			g, cookie := signedGateway(t, pairConfig(t, a, b))
			ctx := context.Background()
			now := time.Now()
			send := func(method, path string) *httptest.ResponseRecorder {
				r := httptest.NewRequest(method, path, nil)
				r.Host = g.host
				r.Header.Set("Origin", g.origin)
				r.AddCookie(cookie)
				w := httptest.NewRecorder()
				g.ServeHTTP(w, r)
				return w
			}
			tick := func() { now = now.Add(2 * time.Second); g.sample(ctx, func() time.Time { return now }) }
			a.otherDatabase.Store(true)
			probes := a.probes.Load()
			for range 8 {
				if send("HEAD", "/readyz").Code != 204 {
					t.Fatal("public probe ignored last healthy sample")
				}
			}
			for _, route := range []string{"/edge/ready", "/edge/identity", "/edge/subject", "/edge/deployment"} {
				if send("GET", route).Code != 404 {
					t.Fatalf("exposed reserved monitor route %s", route)
				}
			}
			if a.probes.Load() != probes {
				t.Fatal("browser request consumed native probe budget")
			}
			for range failures {
				tick()
				if send("GET", "/readyz").Code != 503 || send("POST", "/").Code != 503 || send("GET", edge+"metrics").Code != 503 || a.writes.Load() != 0 {
					t.Fatal("dispatched after failed deployment sample")
				}
			}
			a.otherDatabase.Store(false)
			a.wrongOwner.Store(true)
			b.wrongOwner.Store(true)
			tick()
			if send("POST", "/").Code != 503 || a.writes.Load() != 0 || b.writes.Load() != 0 {
				t.Fatal("accepted a different account owner on recovery")
			}
			a.wrongOwner.Store(false)
			now = now.Add(time.Minute)
			tick()
			if send("GET", "/readyz").Code != 204 || send("POST", "/").Body.String() != "primary" || a.writes.Load() != 1 {
				t.Fatal("did not re-admit fully validated active listener")
			}
		})
	}
}

func TestStaleAutomaticSampleDoesNotAuthorizeDispatch(t *testing.T) {
	a, b := appReplica(t, "old", nil), appReplica(t, "standby", nil)
	g, cookie := signedGateway(t, pairConfig(t, a, b))
	// The last successful sample completed a minute ago; no subsequent sample
	// has run. Neither endpoint may refresh trust on a caller's behalf.
	g.sample(context.Background(), func() time.Time { return time.Now().Add(-time.Minute) })
	before := a.probes.Load()
	for _, path := range []string{"/readyz", "/"} {
		r := httptest.NewRequest("GET", path, nil)
		r.Host = g.host
		r.AddCookie(cookie)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != 503 {
			t.Fatalf("stale sample authorized %s: %d", path, w.Code)
		}
	}
	if a.probes.Load() != before {
		t.Fatal("stale cache caused a demand probe")
	}
}

// Repeated single-sample outages force full recovery checks. Even with all
// 64 native accounts, a healthy listener must not rate-limit its own monitor.
func TestProbeBudgetUnderChurn(t *testing.T) {
	c := edgeConfig(t, 0)
	var keys strings.Builder
	for i := range 64 {
		fmt.Fprintf(&keys, "user%d - %064x\n", i, i+1)
	}
	c.ProbeUser = "user0"
	if err := os.WriteFile(c.KeyFile, []byte(keys.String()), 0600); err != nil {
		t.Fatal(err)
	}
	accounts, err := c.accounts()
	if err != nil {
		t.Fatal(err)
	}
	type account struct{ name, owner string }
	users := map[string]account{}
	for name, p := range accounts {
		users["Bearer "+p.key] = account{name, p.owner}
	}
	var calls [2]atomic.Int32
	var down [2]atomic.Bool
	listen := func(i int) int {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u, ok := users[r.Header.Get("Authorization")]
			if !ok {
				w.WriteHeader(401)
				return
			}
			calls[i].Add(1)
			switch r.URL.Path {
			case "/edge/deployment":
				fmt.Fprint(w, "churn")
			case "/edge/ready":
				if down[i].Load() {
					w.WriteHeader(503)
				} else {
					w.WriteHeader(204)
				}
			case "/edge/identity":
				fmt.Fprint(w, u.name)
			case "/edge/subject":
				fmt.Fprint(w, u.owner)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(s.Close)
		return s.Listener.Addr().(*net.TCPAddr).Port
	}
	c.BackendPort = listen(0)
	c.Failover = &failoverConfig{StandbyPort: listen(1), DeploymentID: "churn"}
	g, err := newGateway(context.Background(), c)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	var counts [65][2]int32
	counts[0] = [2]int32{calls[0].Load(), calls[1].Load()}
	for n := 1; n < len(counts); n++ {
		down[0].Store(n%2 == 1 || n%16 < 4)
		down[1].Store(n%2 == 0 || n%16 > 11)
		now = now.Add(2 * time.Second)
		g.sample(context.Background(), func() time.Time { return now })
		for i := range 2 {
			counts[n][i] = calls[i].Load()
			window := counts[n][i]
			if n >= 30 {
				window -= counts[n-30][i]
			}
			if window > 480 {
				t.Fatalf("port %d spent %d probes in one minute", i, window)
			}
		}
	}
}

func TestAutomaticFailoverRejectsDriftAndDrainsOnce(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	a := appReplica(t, "a", func() { close(entered); <-release })
	b := appReplica(t, "b", nil)
	defer finish()
	c := pairConfig(t, a, b)
	g, cookie := signedGateway(t, c)
	ctx := context.Background()
	send := func(method, path string, cookie *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Host = g.host
		r.Header.Set("Origin", g.origin)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w
	}
	if send("GET", edge+"metrics", nil).Code != 401 {
		t.Fatal("unauthenticated metrics")
	}
	a.denyMetrics.Store(true)
	if send("GET", edge+"metrics", cookie).Code != 403 {
		t.Fatal("metrics without operator policy")
	}
	a.denyMetrics.Store(false)
	done := make(chan string, 1)
	go func() { done <- send("POST", "/", cookie).Body.String() }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("write never entered first listener")
	}
	now := time.Now()
	tick := func() { now = now.Add(2 * time.Second); g.sample(ctx, func() time.Time { return now }) }
	a.unavailable.Store(true)
	tick()
	tick()
	a.unavailable.Store(false)
	tick()
	a.unavailable.Store(true)
	tick()
	tick()
	if g.snapshot().Port != a.port || send("GET", "/", cookie).Code != 503 || send("GET", edge+"metrics", cookie).Code != 503 {
		t.Fatal("dispatched to a failed listener or switched before three failures")
	}
	b.otherDatabase.Store(true)
	tick()
	if g.snapshot().Port != a.port {
		t.Fatal("switched to a different deployment")
	}
	b.otherDatabase.Store(false)
	b.wrongOwner.Store(true)
	now = now.Add(time.Minute)
	tick()
	if g.snapshot().Port != a.port {
		t.Fatal("switched after a non-probe key changed owners")
	}
	b.wrongOwner.Store(false)
	now = now.Add(time.Minute)
	// The file is otherwise a valid manual switch to a reachable third port.
	next := c
	next.BackendPort = appReplica(t, "third", nil).port
	raw, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(c.KeyFile), "edge.json")
	if err = os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := load(path); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if reload(ctx, g, path, c) == nil {
			t.Error("manual reload raced into automatic cutover")
		}
	}()
	tick()
	wg.Wait()
	if send("GET", "/", cookie).Body.String() != "b" || g.snapshot().Draining != 1 {
		t.Fatal("new requests did not switch independently of outstanding write")
	}
	finish()
	if <-done != "a" || a.writes.Load() != 1 || b.writes.Load() != 0 || g.snapshot().Draining != 0 {
		t.Fatal("write was replayed or failed to drain")
	}
	var m metrics
	res := send("GET", edge+"metrics", cookie)
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &m) != nil || m.Switches != 1 || m.Failover.CandidateRejections != 2 || m.Failover.ActiveProbeFailures != 7 || m.Failover.StandbyPort != a.port || m.Failover.LastSwitchReason == "" {
		t.Fatalf("unexpected operator metrics: %s", res.Body)
	}
	a.unavailable.Store(false)
	b.unavailable.Store(true)
	for range 4 {
		tick()
	}
	if g.snapshot().Port != b.port {
		t.Fatal("failed back inside cooldown")
	}
	b.unavailable.Store(false)
	now = now.Add(time.Minute)
	tick()
	if g.snapshot().Port != b.port || g.snapshot().Failover.ConsecutiveFailures != 0 {
		t.Fatal("healthy survivor failed back or retained stale failures")
	}
	b.unavailable.Store(true)
	tick()
	tick()
	tick()
	if send("GET", "/", cookie).Body.String() != "a" || g.snapshot().Switches != 2 {
		t.Fatal("did not recover to a validated former primary on a new failure")
	}
}
