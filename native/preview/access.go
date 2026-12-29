package preview

import (
	"slices"
	"strings"

	"hum/check"
)

// A workspace owner can also do everything a manager can; a manager can do
// everything a member can. These are audiences, not grantable app roles.
type accessChange struct {
	Method   string   `json:"method"`
	Route    string   `json:"route"`
	Approved string   `json:"approved"`
	Actual   string   `json:"actual"`
	Added    []string `json:"addedRoles,omitempty"`
	Removed  []string `json:"removedRoles,omitempty"`
}

var (
	accessExpanded = check.Finding{
		Code:    "access_expanded",
		Message: "The running inbox allowed more people than the owner approved.",
		Fix:     "Stop before publishing. Restore the approved rules and samples or ask the owner to review each added role. Never copy project expectations into the approval list.",
	}
	invalidApproval = check.Finding{
		Code:    "invalid_access_approval",
		Message: "The independent access approval could not be verified.",
		Fix:     "Ask the owner to check HUM_APPROVED_ACCESS. Use one JSON object of exact custom method and route keys with owner, manager or member values. Remove stale approvals after review.",
	}
)

// Call only after live probes agree with every expectation. preview.json is
// editable with the app; it cannot approve its own changes. Built-in routes
// have immutable checks and are never eligible for an approval override.
func (r *Report) reviewAccess(raw string) {
	reject := func(f check.Finding) {
		r.OK = false
		r.Failed = "reviewing workspace access"
		r.Reason = f.Message
		r.Findings = []check.Finding{f}
	}
	roles := [...]string{"owner", "manager", "member"}
	var approved object
	if raw != "{}" {
		if len(raw) > sampleLimit {
			reject(invalidApproval)
			return
		}
		var err error
		approved, err = sampleObject([]byte(raw))
		if err != nil {
			reject(invalidApproval)
			return
		}
		for key, value := range approved {
			role, ok := value.(string)
			if !ok || !slices.Contains(roles[:], role) || r.CustomRouteAccess[key] == "" {
				reject(invalidApproval)
				return
			}
		}
	}
	r.AccessReview = "within_policy"
	for key, actual := range r.CustomRouteAccess {
		prior, ok := approved[key].(string)
		if !ok {
			prior = "owner"
		}
		if prior == actual {
			continue
		}
		method, route, _ := strings.Cut(key, " ")
		diff := accessChange{Method: method, Route: route, Approved: prior, Actual: actual}
		from, to := slices.Index(roles[:], prior), slices.Index(roles[:], actual)
		if from < to {
			diff.Added = roles[from+1 : to+1]
			r.AccessReview = "expanded"
		} else {
			diff.Removed = roles[to+1 : from+1]
		}
		r.AccessChanges = append(r.AccessChanges, diff)
	}
	slices.SortFunc(r.AccessChanges, func(a, b accessChange) int {
		if a.Method == b.Method {
			return strings.Compare(a.Route, b.Route)
		}
		return strings.Compare(a.Method, b.Method)
	})
	if r.AccessReview == "expanded" {
		reject(accessExpanded)
	}
}
