package preview

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInventoryFailsBeforeProbingInvalidRoutes(t *testing.T) {
	for _, entry := range [][]string{{"GET", "/x\u202eprivate"}, {"GET", "//other/:team"}, {"HEAD", "/x"}, {"GET", "/"}, {"GET", "/:team/%2f"}, {"GET"}} {
		r := Check(".", [][]string{{"GET", "/"}, entry}, nil)
		if r.OK || r.Failed != "reading registered workspace routes" || r.Route != "" {
			t.Fatalf("unexpected report: %+v", r)
		}
	}
}

func TestSampleGrantsNeverOverrideBuiltins(t *testing.T) {
	const custom = "GET /api/workspaces/:team/report"
	for _, key := range []string{"GET /api/workspaces/:team/billing", "POST /api/workspaces/:team/grant", "GET /", "HEAD /api/workspaces/:team/report", "GET /api/workspaces/:team/secret"} {
		dir := sampleDir(t)
		data, _ := json.Marshal(object{"access": object{key: "member", custom: "manager"}})
		if err := os.WriteFile(filepath.Join(dir, "preview.json"), data, 0600); err != nil {
			t.Fatal(err)
		}
		r := runCheck(func(c *checker) {
			c.reads = []*checkRoute{newRoute("GET", "/api/workspaces/:team/billing"), newRoute("GET", "/api/workspaces/:team/report")}
			c.writes = []*checkRoute{newRoute("POST", "/api/workspaces/:team/grant")}
			c.bind(dir, checkSpace{team: 1, issue: 1}, checkSpace{team: 2, issue: 1}, inboxWrites("member", "other", editFields()))
		})
		if r.OK || !strings.Contains(r.Reason, "new registered route") {
			t.Fatalf("forged grant accepted or misclassified: %+v", r)
		}
		encoded, _ := json.Marshal(r)
		if strings.Contains(string(encoded), "customRouteAccess") || strings.Contains(string(encoded), key) {
			t.Fatalf("failure disclosed untrusted declaration: %s", encoded)
		}
	}
}

func TestCustomExpectationCannotAuthorizeItsCaller(t *testing.T) {
	const pattern = "/api/workspaces/:team/reports"
	dir := sampleDir(t)
	// Both verbs exist; only the read is declared accessible to managers.
	if err := os.WriteFile(filepath.Join(dir, "preview.json"), []byte(`{"access":{"GET /api/workspaces/:team/reports":"manager"},"POST /api/workspaces/:team/reports":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, role string
		liveStatus   int
		ok           bool
	}{
		{"GET", "member", 200, false}, {"GET", "member", 403, true}, {"GET", "manager", 403, false}, {"GET", "manager", 200, true},
		{"POST", "manager", 200, false}, {"POST", "manager", 403, true},
	} {
		r := runCheck(func(c *checker) {
			get, post := newRoute("GET", pattern), newRoute("POST", pattern)
			c.reads, c.writes = []*checkRoute{get}, []*checkRoute{post}
			c.bind(dir, checkSpace{team: 1, issue: 1}, checkSpace{team: 2, issue: 1}, nil)
			c.active = get
			if tc.method == "POST" {
				c.active = post
			}
			status := c.active.roleDenial(tc.role)
			if status == 0 {
				status = 200
			}
			c.checkResponse(ProbeResult{Status: tc.liveStatus, Header: http.Header{"X-Request-Id": {"req-1"}}, Route: pattern, Body: "private-response"}, "private-cookie", []int{status})
		})
		if r.OK != tc.ok {
			t.Errorf("wrong verdict for %+v: %+v", tc, r)
		}
		encoded, _ := json.Marshal(r)
		if strings.Contains(string(encoded), "private-") {
			t.Fatal("probe data entered report")
		}
	}
}

func TestTrialRequiresEffectConfinedToAuthorizedWorkspace(t *testing.T) {
	v := verifier{marker: "private-marker", details: "private-details", decoy: "other-marker"}
	for _, tc := range []struct {
		verdict, body        string
		denied, peer, wantOK bool
	}{
		{"outside", "", false, false, false}, {"unchanged", "", false, false, false}, {"", "", false, false, false},
		{"scoped", "", true, false, false}, {"outside", "", true, false, false}, {"", "private-details", true, false, false},
		{"unchanged", "other-marker", true, false, false}, {"scoped", "other-marker", false, false, false},
		{"scoped", "private-marker", false, true, false}, {"scoped", "private-marker", false, false, true},
		{"scoped", "other-marker", false, true, true}, {"unchanged", "", true, false, true}, {"", "", true, false, true},
	} {
		r := runCheck(func(c *checker) { v.checkTrial(ProbeResult{Trial: tc.verdict, Body: tc.body}, tc.denied, tc.peer) })
		if r.OK != tc.wantOK || (tc.body != "" && strings.Contains(r.Reason, tc.body)) {
			t.Errorf("incorrect verdict for %+v: %+v", tc, r)
		}
	}
}

func TestObservedHandlerAndExactDeniedStatusRequired(t *testing.T) {
	route := newRoute("GET", "/api/workspaces/:team/reports/:id")
	header := http.Header{"X-Request-Id": {"request-1"}}
	for _, reply := range []ProbeResult{{Status: 403, Header: header, Route: "/api/workspaces/:team/reports/special"}, {Status: 404, Header: header, Route: route.pattern}, {Status: 403, Header: header}, {Status: 403, Route: route.pattern}} {
		r := runCheck(func(c *checker) { c.active = route; c.checkResponse(reply, "session-cookie", []int{403}) })
		if r.OK || r.Route != route.pattern || r.Method != "GET" {
			t.Fatalf("unexpected report: %+v", r)
		}
	}
}
