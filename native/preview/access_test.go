package preview

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestAccessReviewUsesIndependentApprovals(t *testing.T) {
	const route = "/api/workspaces/:team/reports"
	const get, post = "GET " + route, "POST " + route
	// The agent changed both the app grant and its test expectation. The
	// existing checks can pass; neither one is the owner's approval.
	dir := sampleDir(t)
	if err := os.WriteFile(filepath.Join(dir, "preview.json"), []byte(`{"access":{"`+get+`":"member","`+post+`":"manager"},"`+post+`":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	checked := runCheck(func(c *checker) {
		c.reads = []*checkRoute{newRoute("GET", route)}
		c.writes = []*checkRoute{newRoute("POST", route)}
		c.bind(dir, checkSpace{team: 1, issue: 1}, checkSpace{team: 2, issue: 1}, nil)
	})
	if !checked.OK {
		t.Fatal(checked)
	}
	for _, tc := range []struct {
		approval string
		methods  []string
		added    [][]string
	}{
		{"{}", []string{"GET", "POST"}, [][]string{{"manager", "member"}, {"manager"}}},
		{`{"` + get + `":"manager","` + post + `":"manager"}`, []string{"GET"}, [][]string{{"member"}}},
		{`{"` + get + `":"member"}`, []string{"POST"}, [][]string{{"manager"}}},
	} {
		r := checked
		r.reviewAccess(tc.approval)
		if r.OK || len(r.Findings) != 1 || r.Findings[0].Code != "access_expanded" || len(r.AccessChanges) != len(tc.methods) {
			t.Fatalf("missed widening: %+v", r)
		}
		for i, diff := range r.AccessChanges {
			if diff.Method != tc.methods[i] || diff.Route != route || !slices.Equal(diff.Added, tc.added[i]) || len(diff.Removed) != 0 {
				t.Fatalf("wrong newly allowed roles: %+v", diff)
			}
		}
	}
	checked.reviewAccess(`{"` + get + `":"member","` + post + `":"manager"}`)
	if !checked.OK || len(checked.AccessChanges) != 0 {
		t.Fatalf("exact approval rejected: %+v", checked)
	}
}

func TestAccessReviewNarrowingAndNewPrivateRoute(t *testing.T) {
	const p = "/workspaces/:team/report"
	r := Report{OK: true, CustomRouteAccess: map[string]string{"DELETE " + p: "owner", "PATCH " + p: "manager", "GET " + p: "owner"}}
	r.reviewAccess(`{"DELETE ` + p + `":"member","PATCH ` + p + `":"member"}`)
	if !r.OK || len(r.Findings) != 0 || len(r.AccessChanges) != 2 || r.AccessChanges[0].Method != "DELETE" ||
		!slices.Equal(r.AccessChanges[0].Removed, []string{"manager", "member"}) || !slices.Equal(r.AccessChanges[1].Removed, []string{"member"}) {
		t.Fatalf("misreported tighter permissions: %+v", r)
	}
}

func TestAccessReviewRejectsAmbiguousOrUnrelatedApprovals(t *testing.T) {
	const route = "GET /api/workspaces/:team/report"
	for _, raw := range []string{"", "null", "[]", "{} {}", "{", `{"access":{}}`, `{"` + route + `":"private-value"}`,
		`{"` + route + `":true}`, `{"` + route + `":"owner","\u0047ET /api/workspaces/:team/report":"member"}`,
		`{"GET /api/workspaces/:team/private-value":"member"}`, `{"GET /api/workspaces/:team/billing":"member"}`,
		`{"` + route + `":"member"}` + strings.Repeat(" ", 65536)} {
		r := Report{OK: true, CustomRouteAccess: map[string]string{route: "member"}}
		r.reviewAccess(raw)
		if r.OK || len(r.Findings) != 1 || r.Findings[0].Code != "invalid_access_approval" || len(r.AccessChanges) != 0 {
			t.Fatalf("accepted bad approval: %+v", r)
		}
		if data, err := json.Marshal(r); err != nil || strings.Contains(string(data), "private-value") {
			t.Fatal("disclosed approval input")
		}
	}
}
