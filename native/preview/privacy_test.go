package preview

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// A correct status and the right registered handler are not proof that the
// response is safe. Include accepted writes and denials, not just GET pages.
func TestResponsePrivacy(t *testing.T) {
	const route = "/api/workspaces/:team/report"
	const jsonType = "application/json; charset=utf-8"
	for _, tc := range []struct {
		name, actor, method string
		status              int
		kind, body, target  string
		want                string
	}{
		{"renamed email", "member", "GET", 200, jsonType, `{"people":[{"label":"test.person+one\u0040example.invalid"}]}`, "", "private_email"},
		{"duplicate keys", "member", "POST", 201, jsonType, `{"label":"never-print@example.invalid","label":"ok"}`, "", "private_email"},
		{"email as key", "member", "PATCH", 200, jsonType, `{"never-print@example.invalid":true}`, "", "private_email"},
		{"HTML attribute", "member", "GET", 200, "text/html", `<div hidden data-owner="never-print&#64;example.invalid"></div>`, "", "private_email"},
		{"redirect", "member", "POST", 303, "", "", "/done?to=never-print%40example.invalid", "private_email"},
		{"escaped note key", "member", "GET", 200, jsonType, `{"rows":[[{"staff\u004eotes":[{"body":"never-print"}]}]]}`, "", "private_note"},
		{"manual JSON", "member", "PUT", 200, "text/plain", `{"internal_note":"never-print"}`, "", "private_note"},
		{"copied marker", "member", "POST", 201, jsonType, `{"summary":"copied hum-priv\u0061te-never-print"}`, "", "private_note"},
		{"HTML note", "member", "GET", 200, "text/html", `<span>Staff note: never-print</span>`, "", "private_note"},
		{"denied manager", "manager", "GET", 403, jsonType, `{"private_memo":"never-print"}`, "", "private_note"},
		{"former teammate", "removed", "DELETE", 404, "text/plain", "hum-private-never-print", "", "private_note"},
		{"pending invite", "invitee", "POST", 404, "text/plain", "Contact never-print@example.invalid", "", "private_email"},
		{"other team", "other_team", "GET", 404, jsonType, `{"adminNote":"never-print"}`, "", "private_note"},
		{"anonymous", "signed_out", "GET", 401, "text/plain", "never-print@example.invalid", "", "private_email"},
		{"broken JSON", "member", "GET", 200, jsonType, `{"never-print":`, "", "privacy_unchecked"},
		{"trailing JSON", "member", "GET", 200, jsonType, `{} {"never-print":1}`, "", "privacy_unchecked"},
		{"deep JSON", "member", "GET", 200, jsonType, strings.Repeat("[", 80) + strings.Repeat("]", 80), "", "privacy_unchecked"},
		{"normal fields", "member", "GET", 200, jsonType, `{"publicNote":"ask @help","staffNoteCount":2,"staffNotes":[],"internal_note":null,"emailVerified":true}`, "", ""},
		{"normal form", "member", "GET", 200, "text/html", `<label>Email</label><p>No internal notes</p>`, "", ""},
		{"empty write", "member", "DELETE", 204, jsonType, "", "", ""},
		{"owner", "owner", "GET", 200, jsonType, `{"internalNote":"hum-private-never-print"}`, "", ""},
		{"admin", "manager", "GET", 200, jsonType, `{"invite":"never-print@example.invalid"}`, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := runCheck(func(c *checker) {
				c.stage = "workspace access"
				c.actor, c.active = tc.actor, newRoute(tc.method, route)
				cookie := "never-print-cookie"
				if tc.actor == "signed_out" {
					cookie = ""
				}
				h := http.Header{"X-Request-Id": {"test"}, "Content-Type": {tc.kind}, "Location": {tc.target}}
				c.checkResponse(ProbeResult{Status: tc.status, Route: route, Header: h, Body: tc.body}, cookie, []int{tc.status})
			})
			if tc.want == "" {
				if !r.OK || len(r.Findings) != 0 {
					t.Fatalf("safe response rejected: %+v", r)
				}
				return
			}
			if r.OK || len(r.Findings) != 1 || r.Findings[0].Code != tc.want || r.Findings[0].Fix == "" ||
				r.Actor != tc.actor || r.Method != tc.method || r.Route != route || r.AccessReview != "" {
				t.Fatalf("expected %s for %s %s, got %+v", tc.want, tc.actor, tc.method, r)
			}
			encoded, err := json.Marshal(r)
			if err != nil || strings.Contains(string(encoded), "never-print") || strings.Contains(string(encoded), "example.invalid") {
				t.Fatal("private response data in report")
			}
		})
	}
}
