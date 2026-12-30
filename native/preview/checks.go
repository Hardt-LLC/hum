// Package preview checks the real inbox dispatcher using disposable accounts and workspaces.
package preview

import (
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"hum/check"
)

// ProbeResult.Route is the actual registered handler observed for this request,
// not the requested URL. The adapter must correlate observation to X-Request-Id.
// Trial is the result of comparing database snapshots before rolling back.
type ProbeResult struct {
	Status int
	Header http.Header
	Body   string
	Route  string
	Trial  string
}

// Probe dispatches a single private request without following redirects. A
// positive trialTeam requires rollback even when the handler succeeds.
type Probe func(method, path, cookie, contentType, body string, html bool, trialTeam int64) (ProbeResult, error)

type Report struct {
	OK                bool              `json:"ok"`
	Checks            []string          `json:"checks"`
	WorkspaceReads    []string          `json:"workspaceReads,omitzero"`
	WorkspaceWrites   []string          `json:"workspaceWrites,omitzero"`
	CustomRouteAccess map[string]string `json:"customRouteAccess,omitzero"`
	AccessReview      string            `json:"accessReview,omitempty"`
	PrivacyReview     string            `json:"privacyReview,omitempty"`
	AccessChanges     []accessChange    `json:"accessChanges,omitempty"`
	Failed            string            `json:"failed,omitempty"`
	Method            string            `json:"method,omitempty"`
	Route             string            `json:"route,omitempty"`
	Reason            string            `json:"reason,omitempty"`
	Actor             string            `json:"actor,omitempty"`
	ExpectedStatus    []int             `json:"expectedStatus,omitempty"`
	ActualStatus      int               `json:"actualStatus,omitempty"`
	Findings          []check.Finding   `json:"findings,omitempty"`
}

type checkRoute struct {
	method, pattern, key, target, peer string
	html                               bool
	writeRule
}

func newRoute(method, pattern string) *checkRoute {
	return &checkRoute{method: method, pattern: pattern, key: method + " " + pattern, html: !strings.HasPrefix(pattern, "/api/")}
}

type checker struct {
	stage         string
	checks        []string
	reads, writes []*checkRoute
	custom        map[string]string
	active        *checkRoute
	actor         string
	send          Probe
}

func runCheck(run func(*checker)) (report Report) {
	c := &checker{checks: []string{}, custom: map[string]string{}}
	defer func() {
		if p := recover(); p != nil {
			f, ok := p.(checkFailure)
			if !ok {
				panic(p)
			}
			report = Report{Checks: c.checks, Failed: c.stage, Reason: f.reason, Findings: []check.Finding{f.finding},
				ExpectedStatus: f.expected, ActualStatus: f.actual}
			if c.active != nil {
				report.Method, report.Route, report.Actor = c.active.method, c.active.pattern, c.actor
			}
		}
	}()
	run(c)
	report = Report{OK: true, Checks: c.checks, CustomRouteAccess: c.custom, WorkspaceReads: make([]string, len(c.reads)), WorkspaceWrites: make([]string, len(c.writes))}
	for i, r := range c.reads {
		report.WorkspaceReads[i] = r.pattern
	}
	for i, r := range c.writes {
		report.WorkspaceWrites[i] = r.key
	}
	return report
}

// Check inventories the registered routes and runs all probes sequentially on
// the very same instance that can subsequently be offered as a local preview.
func Check(pkg string, routes [][]string, send Probe) Report {
	report := runCheck(func(c *checker) { c.inspect(routes); c.send = send; v := verifier{checker: c}; v.verify(pkg) })
	if report.OK {
		report.PrivacyReview = "sampled"
	}
	return report
}

func (c *checker) passed() { c.checks = append(c.checks, c.stage) }

var requiredRoutes = [...]string{"GET /", "GET /api/workspaces", "POST /workspaces", "POST /api/workspaces", "GET /workspaces/:team", "GET /api/workspaces/:team/issues", "GET /workspaces/:team/issues/:issue", "GET /api/workspaces/:team/issues/:issue", "POST /workspaces/:team/issues/:issue/edit", "PATCH /api/workspaces/:team/issues/:issue"}

// Match JavaScript's UTF-16 string ordering even for supplementary runes.
func routeLess(a, b string) bool {
	for a != "" && b != "" && a[0] < 128 && b[0] < 128 {
		if a[0] != b[0] {
			return a[0] < b[0]
		}
		a, b = a[1:], b[1:]
	}
	if a == "" || b == "" {
		return a < b
	}
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b))) < 0
}

func (c *checker) inspect(routes [][]string) {
	c.stage = "reading registered workspace routes"
	inventory.require(routes != nil, "")
	seen := make(map[string]bool, len(routes))
	for _, entry := range routes {
		inventory.require(len(entry) == 2, "")
		method, pattern := entry[0], entry[1]
		switch method {
		case "GET", "POST", "PUT", "PATCH", "DELETE":
		default:
			inventory.require(false, "")
		}
		inventory.require(safePattern(pattern), "")
		key := method + " " + pattern
		inventory.require(!seen[key], "")
		seen[key] = true
		if slices.Contains(requiredRoutes[:4], key) {
			continue
		}
		r := newRoute(method, pattern)
		if method == "GET" {
			c.reads = append(c.reads, r)
		} else {
			c.writes = append(c.writes, r)
		}
	}
	for _, key := range requiredRoutes {
		if !seen[key] {
			inventory.require(false, "Missing required inbox route: "+key+".")
		}
	}
	for _, routes := range [][]*checkRoute{c.reads, c.writes} {
		sort.Slice(routes, func(i, j int) bool { return routeLess(routes[i].key, routes[j].key) })
	}
}

func (c *checker) checkResponse(r ProbeResult, cookie string, statuses []int) {
	if !slices.Contains(statuses, r.Status) {
		n := make([]string, len(statuses))
		for i, s := range statuses {
			n[i] = strconv.Itoa(s)
		}
		panic(checkFailure{finding: check.Finding(c.statusProblem(statuses, r.Status)), expected: statuses, actual: r.Status,
			reason: "Expected HTTP " + strings.Join(n, ",") + ", received " + strconv.Itoa(r.Status) + "."})
	}
	if c.active != nil {
		if cookie != "" {
			handlerProblem.require(r.Header.Get("X-Request-Id") != "" && r.Route == c.active.pattern, handlerProblem.Message)
		}
		c.checkPrivacy(r)
	}
}

func (c *checker) request(cookie, path, method string, data sampleBody, html bool, trial int64, statuses ...int) ProbeResult {
	r, err := c.send(method, path, cookie, data.contentType, data.body, html, trial)
	workerProblem.require(err == nil, "")
	c.checkResponse(r, cookie, statuses)
	return r
}
