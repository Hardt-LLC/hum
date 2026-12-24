// A loopback browser gateway. Identity authenticates people; only Rattle
// decides which requests and attachment operations their keys may perform.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"

	"hum/edge/identity"
	"hum/edge/objects"
)

const edge = "/_hum/edge/"

func addr(port int) string { return fmt.Sprintf("127.0.0.1:%d", port) }

type metrics struct {
	Port                    int             `json:"backendPort"`
	Active                  int             `json:"active"`
	Draining                int             `json:"draining"`
	DrainingByPort          map[int]int     `json:"drainingByPort"`
	UnconfirmedWritesByPort map[int]uint64  `json:"unconfirmedWritesByPort,omitempty"`
	Requests                uint64          `json:"requests"`
	Failures                uint64          `json:"backendFailures"`
	Switches                uint64          `json:"switches"`
	Rejected                uint64          `json:"rejectedSwitches"`
	Failover                failoverMetrics `json:"failover,omitzero"`
}

type backendSlot struct{ port, pending int }

type gateway struct {
	host, origin string
	principals   map[string]principal
	probe        string
	identity     *identity.Service
	files        *objects.Store
	transport    http.Transport
	tlsConfig    *tls.Config
	lifetime     context.Context // canceled by SIGINT/SIGTERM, never used for admitted requests
	auto         *failoverConfig // immutable startup pair
	routing      sync.Mutex      // serializes promotions and full scans, not active health probes
	nextAttempt  time.Time
	nextFull     [2]time.Time
	readyUntil   time.Time // guarded by mu; zero quarantines the active slot
	mu           sync.Mutex
	current      *backendSlot
	retired      map[int]struct{} // ports previously active in this process
	drainChanged chan struct{}    // allocated only when an operator is waiting
	selecting    int              // target of an operator switch that has not yet published
	stats        metrics
}

func newGateway(ctx context.Context, c config) (*gateway, error) {
	principals, err := c.accounts()
	if err != nil {
		return nil, err
	}
	users := make(map[string]string, len(principals))
	for name, p := range principals {
		users[name] = p.owner
	}
	g := &gateway{host: addr(c.Port), origin: "http://" + addr(c.Port), principals: principals, probe: principals[c.ProbeUser].key, lifetime: ctx, auto: c.Failover, retired: make(map[int]struct{})}
	g.stats.DrainingByPort = make(map[int]int)
	if c.TLS != nil {
		g.tlsConfig, err = c.TLS.serverConfig()
		if err != nil {
			return nil, err
		}
		g.origin = "https://" + g.host
	}
	if c.Failover != nil && !c.Failover.valid(c.Port, c.BackendPort) {
		return nil, errors.New("failover requires distinct loopback backend ports and a valid deploymentId")
	}
	// A fresh connection per dispatch: no idle connection retry, including
	// when the browser supplied an idempotency header. Never use env proxies.
	g.transport = http.Transport{DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: 15 * time.Second, MaxResponseHeaderBytes: 16384}
	g.identity, err = identity.New(ctx, c.Identity, g.origin, users)
	if err != nil {
		return nil, err
	}
	if c.Objects != nil {
		if c.Objects.Directory == c.Identity.Directory {
			return nil, errors.New("use separate object and identity directories")
		}
		g.files, err = objects.New(*c.Objects)
		if err != nil {
			return nil, err
		}
	}
	if c.Failover != nil {
		if err := g.validate(ctx, c.Failover.StandbyPort); err != nil {
			return nil, fmt.Errorf("standby: %w", err)
		}
		g.stats.Failover = failoverMetrics{StandbyPort: c.Failover.StandbyPort, Maintenance: bool(c.Failover.Maintenance), State: "healthy", Reason: "startup_validated"}
	}
	if err := g.switchTo(ctx, c.BackendPort); err != nil {
		return nil, err
	}
	if g.auto != nil {
		g.readyUntil = time.Now().Add(sampleFreshness)
	}
	return g, nil
}

func (g *gateway) snapshot() metrics {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.snapshotLocked()
}

func (g *gateway) snapshotLocked() metrics {
	m := g.stats
	m.DrainingByPort = maps.Clone(m.DrainingByPort)
	m.UnconfirmedWritesByPort = maps.Clone(m.UnconfirmedWritesByPort)
	return m
}
func (g *gateway) failed()   { g.mu.Lock(); g.stats.Failures++; g.mu.Unlock() }
func (g *gateway) rejected() { g.mu.Lock(); g.stats.Rejected++; g.mu.Unlock() }

// Neither redirects nor credentials supplied by a browser enter this check.
func (g *gateway) check(ctx context.Context, port int, route, key, expectedBody string) int {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, "GET", "http://"+addr(port)+route, nil)
	if key != "" {
		r.Header.Set("Authorization", "Bearer "+key)
	}
	response, err := g.transport.RoundTrip(r)
	if err != nil {
		g.failed()
		return 503
	}
	defer response.Body.Close()
	if expectedBody != "" && response.StatusCode == 200 {
		name, err := io.ReadAll(io.LimitReader(response.Body, 129))
		if err != nil || string(name) != expectedBody {
			return 403
		}
	}
	if response.StatusCode >= 500 {
		g.failed()
	}
	return response.StatusCode
}

func (g *gateway) healthIssue(ctx context.Context, port int) string {
	if g.check(ctx, port, "/edge/ready", "", "") != 401 || g.check(ctx, port, "/edge/ready", g.probe, "") != 204 {
		return "readiness_not_confirmed"
	}
	if g.auto != nil && g.check(ctx, port, "/edge/deployment", g.probe, g.auto.DeploymentID) != 200 {
		return "deployment_not_confirmed"
	}
	return ""
}

func (g *gateway) publicReady(ctx context.Context) bool {
	if g.lifetime.Err() != nil {
		return false
	}
	g.mu.Lock()
	if g.auto != nil {
		ready := time.Now().Before(g.readyUntil)
		g.mu.Unlock()
		return ready && g.lifetime.Err() == nil
	}
	slot := g.current
	g.mu.Unlock()
	if g.healthIssue(ctx, slot.port) != "" {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return slot == g.current && g.lifetime.Err() == nil
}

// Never dispatch a browser request to a candidate to decide whether it works.
func (g *gateway) validate(ctx context.Context, port int) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if port < 1 || port > 65535 || addr(port) == g.host || g.healthIssue(ctx, port) != "" {
		return errors.New("backend failed the keyed readiness or deployment checks")
	}
	if g.check(ctx, port, "/edge/identity", "", "") != 401 || g.check(ctx, port, "/edge/subject", "", "") != 401 || g.auto != nil && g.check(ctx, port, "/edge/deployment", "", "") != 401 {
		return errors.New("backend did not deny anonymous identity or deployment probes")
	}
	for user, p := range g.principals {
		if g.check(ctx, port, "/edge/identity", p.key, user) != 200 || g.check(ctx, port, "/edge/subject", p.key, p.owner) != 200 {
			return errors.New("backend did not confirm every native principal")
		}
	}
	return ctx.Err()
}

func (g *gateway) switchTo(ctx context.Context, port int) error {
	g.routing.Lock()
	defer g.routing.Unlock()
	g.mu.Lock()
	g.selecting = port
	g.notifyDrainLocked()
	g.mu.Unlock()
	err := g.validate(ctx, port)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.selecting = 0
	if err != nil {
		g.stats.Rejected++
		return err
	}
	if err := g.lifetime.Err(); err != nil {
		return err
	}
	g.publishLocked(port)
	return nil
}

// A request holds its slot until the entire reply has been copied. Later
// switches cannot lose outstanding requests in earlier draining generations.
func (g *gateway) publishLocked(port int) {
	if g.current != nil {
		if g.current.port == port {
			return
		}
		g.retired[g.current.port] = struct{}{}
		if n := g.current.pending; n != 0 {
			g.stats.Draining += n
			g.stats.DrainingByPort[g.current.port] += n
		}
		g.stats.Switches++
		g.notifyDrainLocked()
	}
	g.current = &backendSlot{port: port}
	g.stats.Port = port
}

func (g *gateway) begin() *backendSlot {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.lifetime.Err() != nil || g.stats.Active >= 128 || g.auto != nil && !time.Now().Before(g.readyUntil) {
		return nil
	}
	g.current.pending++
	g.stats.Active++
	g.stats.Requests++
	return g.current
}
func (g *gateway) end(slot *backendSlot) {
	g.mu.Lock()
	defer g.mu.Unlock()
	slot.pending--
	g.stats.Active--
	if g.current != slot {
		g.stats.Draining--
		g.stats.DrainingByPort[slot.port]--
		if g.stats.DrainingByPort[slot.port] == 0 {
			delete(g.stats.DrainingByPort, slot.port)
			g.notifyDrainLocked()
		}
	}
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	p := r.URL.Path
	if r.Host != g.host || r.URL.IsAbs() || r.URL.User != nil || !strings.HasPrefix(p, "/") || strings.ContainsRune(p, '\\') || p != path.Clean(p) || r.Header.Get("Upgrade") != "" {
		http.Error(w, "Invalid request.", 400)
		return
	}
	if len(r.Header.Values("Authorization")) != 0 {
		http.Error(w, "Use browser sign-in.", 401)
		return
	}
	if p != "/_hum/edge/callback" || r.Method != "GET" {
		if !g.sameOrigin(r) {
			http.Error(w, "A same-origin request is required.", 403)
			return
		}
	}
	if (p == "/livez" || p == "/readyz") && (r.Method == "GET" || r.Method == "HEAD") {
		if p == "/readyz" && !g.publicReady(r.Context()) {
			http.Error(w, "Unavailable", 503)
			return
		}
		w.WriteHeader(204)
		return
	}
	if g.lifetime.Err() != nil {
		http.Error(w, "Gateway is shutting down.", 503)
		return
	}
	if g.auto != nil {
		// Do not lend a browser a native probe key to spend the monitor's quota.
		switch p {
		case "/edge/ready", "/edge/deployment", "/edge/identity", "/edge/subject":
			http.NotFound(w, r)
			return
		}
	}
	files := p == edge+"files" || strings.HasPrefix(p, edge+"files/")
	observe := p == edge+"metrics"
	if p == "/_hum" || strings.HasPrefix(p, "/_hum/") {
		if !strings.HasPrefix(p, edge) || r.URL.EscapedPath() != p {
			http.NotFound(w, r)
			return
		}
		if !files && !observe {
			g.identity.ServeHTTP(w, r)
			return
		}
	}
	user, ok := g.identity.User(r)
	if !ok {
		if r.Method == "GET" && !files && !observe && strings.Contains(r.Header.Get("Accept"), "text/html") {
			http.Redirect(w, r, edge+"login", 303)
			return
		}
		http.Error(w, "Sign in first.", 401)
		return
	}
	slot := g.begin()
	if slot == nil {
		http.Error(w, "Backend unavailable or busy.", 503)
		return
	}
	defer g.end(slot)
	pkey := g.principals[user]
	if files || observe {
		var oldPort int
		if r.URL.RawQuery != "" || r.URL.ForceQuery {
			if observe {
				oldPort = drainQueryPort(r.URL.RawQuery)
			}
			if oldPort == 0 {
				http.Error(w, "Unexpected query parameters.", 400)
				return
			}
		}
		route := "/edge/files"
		if observe {
			if r.Method != "GET" {
				w.Header().Set("Allow", "GET")
				http.Error(w, "Method Not Allowed", 405)
				return
			}
			route = "/edge/metrics"
		} else if g.files == nil {
			http.NotFound(w, r)
			return
		}
		switch g.check(r.Context(), slot.port, route, pkey.key, "") {
		case 204:
		case 401, 403:
			http.Error(w, "Access denied.", 403)
			return
		case 429:
			http.Error(w, "Too many requests.", 429)
			return
		default:
			http.Error(w, "Policy unavailable.", 503)
			return
		}
		if observe {
			var m metrics
			if oldPort != 0 {
				var status int
				m, status = g.waitDrained(r.Context(), slot, oldPort)
				if status != http.StatusOK {
					http.Error(w, http.StatusText(status), status)
					return
				}
			} else {
				m = g.snapshot()
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(m)
			return
		}
		g.files.Serve(w, r, pkey.owner)
		return
	}
	g.forward(w, r, slot.port, pkey.key)
}

func (g *gateway) sameOrigin(r *http.Request) bool {
	sites := r.Header.Values("Sec-Fetch-Site")
	if len(sites) > 1 || len(sites) == 1 && sites[0] != "same-origin" && sites[0] != "none" {
		return false
	}
	origins := r.Header.Values("Origin")
	if len(origins) > 0 {
		return len(origins) == 1 && origins[0] == g.origin
	}
	return r.Method == "GET" || r.Method == "HEAD"
}

func (g *gateway) forward(w http.ResponseWriter, r *http.Request, port int, key string) {
	if r.ContentLength < 0 || len(r.Header.Values("Content-Type")) > 1 || len(r.Header.Values("Content-Encoding")) != 0 {
		http.Error(w, "Use an explicit length and unencoded body.", 400)
		return
	}
	if r.ContentLength > 65536 {
		http.Error(w, "Request too large.", 413)
		return
	}
	parent := r.Context()
	if parent.Err() != nil {
		return
	}
	write := r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS"
	if write {
		// A disconnect does not cancel a transaction already running in Hum.
		// Keep the admission until the backend responds or our own deadline fires.
		parent = context.WithoutCancel(parent)
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	// Construct a new request, not a copy: cookies, proxy hints, identity,
	// hop-by-hop headers, client-controlled Host and trailers stop here.
	target := &url.URL{Scheme: "http", Host: addr(port), Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery, ForceQuery: r.URL.ForceQuery}
	req := (&http.Request{Method: r.Method, URL: target, Header: make(http.Header), Body: r.Body, ContentLength: r.ContentLength}).WithContext(ctx)
	if r.ContentLength == 0 {
		req.Body = nil
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if media := r.Header.Get("Content-Type"); media != "" {
		req.Header.Set("Content-Type", media)
	}
	res, err := g.transport.RoundTrip(req)
	if err != nil {
		g.failed()
		// A failed dial never dispatched. Otherwise a missing final response
		// cannot be resolved by a later health probe or a new routing generation.
		var op *net.OpError
		if write && !(errors.As(err, &op) && op.Op == "dial") {
			g.mu.Lock()
			if g.stats.UnconfirmedWritesByPort == nil {
				g.stats.UnconfirmedWritesByPort = make(map[int]uint64)
			}
			g.stats.UnconfirmedWritesByPort[port]++
			g.notifyDrainLocked()
			g.mu.Unlock()
		}
		http.Error(w, "Backend unavailable. Check stored state before retrying.", 503)
		return
	}
	defer res.Body.Close()
	if res.StatusCode >= 500 {
		g.failed()
	}
	for _, name := range []string{"Content-Type", "Content-Length", "Content-Security-Policy", "Content-Disposition", "Allow", "Location", "Server-Timing"} {
		if v := res.Header.Get(name); v != "" {
			w.Header().Set(name, v)
		}
	}
	w.WriteHeader(res.StatusCode)
	if _, err := io.Copy(w, res.Body); err != nil {
		g.failed()
		panic(http.ErrAbortHandler)
	}
}
