package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func browserRequest(ctx context.Context, g *gateway, cookie *http.Cookie, method, path string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, nil).WithContext(ctx)
	r.Host = g.host
	r.Header.Set("Origin", g.origin)
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func drainQuery(port int) string { return edge + "metrics?waitDrained=" + strconv.Itoa(port) }

func TestWaitDrainedCountsEveryGenerationOfThePort(t *testing.T) {
	ctx := context.Background()
	// Each backend write returns its own release handle and stays there until released.
	entered := make(chan chan struct{}, 3)
	stop := make(chan struct{})
	defer close(stop)
	slow := func() {
		release := make(chan struct{})
		entered <- release
		select {
		case <-release:
		case <-stop:
		}
	}
	a, b, c := appReplica(t, "a", slow), appReplica(t, "b", slow), appReplica(t, "c", nil)
	g, cookie := start(t, a.port)
	hold := func() func(string) {
		t.Helper()
		done := make(chan string, 1)
		go func() { done <- browserRequest(ctx, g, cookie, "POST", "/").Body.String() }()
		select {
		case release := <-entered:
			return func(want string) {
				close(release)
				if got := <-done; got != want {
					t.Fatalf("in-flight write returned %q, want %q", got, want)
				}
			}
		case <-time.After(3 * time.Second):
			t.Fatal("write did not enter backend")
			return nil
		}
	}
	switchTo := func(port int) {
		t.Helper()
		if err := g.switchTo(ctx, port); err != nil {
			t.Fatal(err)
		}
	}
	a1 := hold()
	switchTo(b.port)
	b1 := hold()
	switchTo(a.port)
	a2 := hold()
	switchTo(c.port)
	var m struct {
		Draining       int         `json:"draining"`
		DrainingByPort map[int]int `json:"drainingByPort"`
	}
	res := browserRequest(ctx, g, cookie, "GET", edge+"metrics")
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &m) != nil || m.Draining != 3 || m.DrainingByPort[a.port] != 2 || m.DrainingByPort[b.port] != 1 {
		t.Fatalf("missing overlapping ports in authenticated metrics: %d %s", res.Code, res.Body)
	}
	a1("a")
	if res := browserRequest(ctx, g, nil, "GET", drainQuery(a.port)); res.Code != 401 {
		t.Fatal("anonymous drain observation")
	}
	c.denyMetrics.Store(true)
	if res := browserRequest(ctx, g, cookie, "GET", drainQuery(a.port)); res.Code != 403 {
		t.Fatal("drain wait ignored metrics policy")
	}
	c.denyMetrics.Store(false)
	deadline, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	if res := browserRequest(deadline, g, cookie, "GET", drainQuery(a.port)); res.Code != 408 {
		t.Fatalf("wait returned %d while a second generation was still writing", res.Code)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- browserRequest(ctx, g, cookie, "GET", drainQuery(a.port)) }()
	a2("a")
	select {
	case res := <-done:
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &m) != nil || m.Draining != 1 {
			t.Fatalf("one port still blocked retirement of another: %d %s", res.Code, res.Body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("drained waiter not released")
	}
	b1("b")
	if a.writes.Load() != 2 || b.writes.Load() != 1 || c.writes.Load() != 0 {
		t.Fatal("write replayed or lost")
	}
	if res := browserRequest(ctx, g, cookie, "GET", drainQuery(c.port)); res.Code != 409 {
		t.Fatal("current port reported safe")
	}
}

func TestDrainingDoesNotLoseDisconnectedWriter(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	a := appReplica(t, "a", func() { close(entered); <-release })
	b := appReplica(t, "b", nil)
	g, cookie := start(t, a.port)
	done := make(chan int, 1)
	go func() { done <- browserRequest(ctx, g, cookie, "POST", "/").Code }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("write not admitted")
	}
	if err := g.switchTo(ctx, b.port); err != nil {
		t.Fatal(err)
	}
	cancel()
	deadline, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer stop()
	if res := browserRequest(deadline, g, cookie, "GET", drainQuery(a.port)); res.Code != 408 {
		t.Fatalf("disconnected browser released a pending write: %d", res.Code)
	}
	release <- struct{}{}
	if <-done != 200 || a.writes.Load() != 1 || browserRequest(context.Background(), g, cookie, "GET", drainQuery(a.port)).Code != 200 {
		t.Fatal("write did not finish exactly once before retirement")
	}
}

func TestLostUpstreamReplyPreventsRetirement(t *testing.T) {
	ctx := context.Background()
	a := appReplica(t, "a", func() { panic(http.ErrAbortHandler) })
	b := appReplica(t, "b", nil)
	g, cookie := start(t, a.port)
	if res := browserRequest(ctx, g, cookie, "POST", "/"); res.Code != 503 || a.writes.Load() != 1 {
		t.Fatal("expected one dispatch with an unknown outcome")
	}
	for _, port := range []int{b.port, a.port, b.port} {
		if err := g.switchTo(ctx, port); err != nil {
			t.Fatal(err)
		}
	}
	if res := browserRequest(ctx, g, cookie, "GET", drainQuery(a.port)); res.Code != 409 || g.snapshot().UnconfirmedWritesByPort[a.port] != 1 {
		t.Fatal("a later generation cannot resolve an earlier unknown write")
	}
}

func TestActiveSampleDuringRejectedHandoff(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	var hold atomic.Bool
	a := appReplica(t, "a", nil)
	b := replicaWithProbe(t, "b", nil, func() {
		if hold.Load() {
			close(entered)
			<-release
		}
	})
	ctx := context.Background()
	g, err := newGateway(ctx, pairConfig(t, a, b))
	if err != nil {
		t.Fatal(err)
	}
	hold.Store(true)
	b.unavailable.Store(true)
	done := make(chan error, 1)
	go func() { done <- g.planned(ctx, b.port, true) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("handoff never reached the standby")
	}
	sampled := make(chan struct{})
	go func() { g.sample(ctx, time.Now); close(sampled) }()
	select {
	case <-sampled:
		if g.snapshot().Failover.Reason != "active_ready" || !g.publicReady(ctx) {
			t.Fatal("active lease was not refreshed during standby validation")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("standby blocked the active health sample")
	}
	release <- struct{}{}
	if <-done == nil || !g.publicReady(ctx) || g.snapshot().Failover.Maintenance {
		t.Fatal("rejected handoff changed admission or maintenance")
	}
}

func TestPlannedFailoverMaintenanceAndRearm(t *testing.T) {
	a, b := appReplica(t, "a", nil), appReplica(t, "b", nil)
	original := pairConfig(t, a, b)
	g, cookie := signedGateway(t, original)
	ctx := context.Background()
	path := filepath.Join(filepath.Dir(original.KeyFile), "edge.json")
	writePair := func(maintenance maintenanceFlag) {
		t.Helper()
		next := original
		next.BackendPort = b.port
		pair := *original.Failover
		pair.StandbyPort, pair.Maintenance = a.port, maintenance
		next.Failover = &pair
		raw, err := json.Marshal(next)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if res := browserRequest(ctx, g, cookie, "GET", drainQuery(b.port)); res.Code != 409 {
		t.Fatal("automatic failback target reported safe")
	}
	writePair(true)
	if err := reload(ctx, g, path, original); err != nil {
		t.Fatal(err)
	}
	if res := browserRequest(ctx, g, cookie, "POST", "/"); res.Body.String() != "b" || b.writes.Load() != 1 || a.writes.Load() != 0 {
		t.Fatal("planned handoff did not select standby")
	}
	if g.snapshot().Failover.LastSwitchReason != "operator_handoff" {
		t.Fatal("planned promotion indistinguishable from a failure")
	}
	if res := browserRequest(ctx, g, cookie, "GET", drainQuery(a.port)); res.Code != 200 {
		t.Fatal("drained maintenance port not safe")
	}
	b.unavailable.Store(true)
	before := a.probes.Load()
	now := time.Now().Add(time.Minute)
	tick := func() { now = now.Add(probeInterval); g.sample(ctx, func() time.Time { return now }) }
	for range 4 {
		tick()
	}
	if a.probes.Load() != before || g.snapshot().Port != b.port || browserRequest(ctx, g, cookie, "POST", "/").Code != 503 {
		t.Fatal("automatic recovery reused a retired port")
	}
	// Null is not an explicit rearm and must not drop a maintenance fence.
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, bytes.Replace(raw, []byte(`"maintenance":true`), []byte(`"maintenance":null`), 1), 0600); err != nil {
		t.Fatal(err)
	}
	if err := reload(ctx, g, path, original); err == nil {
		t.Fatal("null maintenance silently rearmed the retired port")
	}
	tick()
	if a.probes.Load() != before {
		t.Fatal("invalid reload removed the maintenance fence")
	}
	writePair(false)
	if err := reload(ctx, g, path, original); err != nil {
		t.Fatal(err)
	}
	tick()
	if res := browserRequest(ctx, g, cookie, "GET", "/"); res.Body.String() != "a" {
		t.Fatal("rearmed standby did not recover a failed active listener")
	}
}

// A port which was previously drained is not safe while a fresh promotion is
// checking it. Block a real keyed probe to keep that interval deterministic.
func TestWaitDrainedRejectsPortUnderValidation(t *testing.T) {
	ctx := context.Background()
	active := appReplica(t, "active", nil)
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	var hold atomic.Bool
	candidate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/edge/ready":
			if hold.Load() {
				close(entered)
				<-release
			}
			w.WriteHeader(204)
		case "/edge/identity":
			fmt.Fprint(w, "operator")
		case "/edge/subject":
			fmt.Fprint(w, "171bdf0b95bd2b9630f653f908d6753a58300f8248e102dc477e768801dfd227")
		}
	}))
	t.Cleanup(candidate.Close)
	port := candidate.Listener.Addr().(*net.TCPAddr).Port
	g, cookie := start(t, port)
	if err := g.switchTo(ctx, active.port); err != nil {
		t.Fatal(err)
	}
	hold.Store(true)
	done := make(chan error, 1)
	go func() { done <- g.switchTo(ctx, port) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("candidate probe not reached")
	}
	if w := browserRequest(ctx, g, cookie, "GET", drainQuery(port)); w.Code != 409 {
		t.Fatalf("retirement clearance during promotion: %d", w.Code)
	}
	release <- struct{}{}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestRejectedPlannedFailoverSharesProbeBudget(t *testing.T) {
	a, b := appReplica(t, "a", nil), appReplica(t, "b", nil)
	original := pairConfig(t, a, b)
	g, err := newGateway(context.Background(), original)
	if err != nil {
		t.Fatal(err)
	}
	next := original
	next.BackendPort = b.port
	next.Failover = &failoverConfig{StandbyPort: a.port, DeploymentID: original.Failover.DeploymentID}
	raw, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(original.KeyFile), "edge.json")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	b.wrongOwner.Store(true)
	before := b.probes.Load()
	if err := reload(context.Background(), g, path, original); err == nil || g.snapshot().Port != a.port || b.probes.Load() == before {
		t.Fatal("planned switch skipped identity validation or displaced healthy listener")
	}
	b.wrongOwner.Store(false)
	before = b.probes.Load()
	if err := reload(context.Background(), g, path, original); err == nil || b.probes.Load() != before {
		t.Fatal("repeated reload bypassed the monitor's validation budget")
	}
	if !g.publicReady(context.Background()) || g.snapshot().Failover.CandidateRejections != 1 {
		t.Fatal("a rejected handoff disturbed healthy admission or went unreported")
	}
}

func TestShutdownClosesAdmissionButCompletesAdmittedWrite(t *testing.T) {
	for _, auto := range []bool{false, true} {
		t.Run(fmt.Sprint(auto), func(t *testing.T) {
			entered, release := make(chan struct{}, 1), make(chan struct{})
			defer close(release)
			a := appReplica(t, "a", func() { entered <- struct{}{}; <-release })
			c := edgeConfig(t, a.port)
			if auto {
				c = pairConfig(t, a, appReplica(t, "b", nil))
			}
			life, stop := context.WithCancel(context.Background())
			defer stop()
			g, cookie := signedGatewayContext(t, life, c)
			done := make(chan string, 1)
			go func() { done <- browserRequest(context.Background(), g, cookie, "POST", "/").Body.String() }()
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("write not admitted")
			}
			stop()
			for _, path := range []string{"/readyz", "/", edge + "metrics", edge + "login"} {
				if res := browserRequest(context.Background(), g, cookie, "GET", path); res.Code != 503 {
					t.Fatalf("shutdown still admits %s: %d", path, res.Code)
				}
			}
			release <- struct{}{}
			if <-done != "a" || a.writes.Load() != 1 {
				t.Fatal("shutdown abandoned or replayed an admitted write")
			}
		})
	}
}
