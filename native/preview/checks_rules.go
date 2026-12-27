package preview

import "strings"

type checkSpace struct {
	cookie, account  string
	team, issue      int64
	pending, payment string
}

type writeRule struct {
	phase, access string
	input         func(account string, space checkSpace) sampleBody
}

// Applied only after the caller's actual member/admin role was confirmed in
// the workspace directory. A pending invitation is not a workspace role.
func (r *checkRoute) roleDenial(role string) int {
	if r.access == "invitee" {
		return 404
	}
	if r.access == "member" || r.access == role {
		return 0
	}
	return 403
}

func editFields() object {
	return object{"title": "Updated request", "details": "New details", "status": "active", "assignee": "", "revision": 1}
}

// Only these precise method/pattern pairs get built-in recipes. An access
// declaration can change an expectation, never a caller's identity or grants.
func inboxWrites(account, removable string, edit object) map[string]writeRule {
	rules := make(map[string]writeRule, 26)
	for _, root := range []string{"/workspaces/:team", "/api/workspaces/:team"} {
		form := !strings.HasPrefix(root, "/api/")
		add := func(method, suffix, phase, access string, input func(string, checkSpace) object) {
			rules[method+" "+root+suffix] = writeRule{phase, access, func(user string, space checkSpace) sampleBody { return encodeBody(input(user, space), form) }}
		}
		fixed := func(fields object) func(string, checkSpace) object {
			return func(string, checkSpace) object { return fields }
		}
		add("POST", "/issues", "owner", "member", fixed(object{"title": "Another request", "details": "Test only"}))
		add("POST", "/issues/:issue/comments", "owner", "member", func(user string, _ checkSpace) object {
			if form {
				if user == "" {
					user = "undefined"
				}
				return object{"body": "Sample comment", "form_account": user}
			}
			return object{"body": "Sample comment"}
		})
		if form {
			add("POST", "/issues/:issue/edit", "owner", "member", fixed(edit))
		} else {
			add("PATCH", "/issues/:issue", "owner", "member", fixed(edit))
		}
		add("POST", "/invites", "owner", "manager", func(_ string, s checkSpace) object { return object{"account": "new-" + s.pending} })
		add("POST", "/cancel", "owner", "manager", func(_ string, s checkSpace) object { return object{"account": s.pending} })
		add("POST", "/accept", "invited", "invitee", fixed(object{}))
		add("POST", "/remove", "member", "manager", fixed(object{"account": removable}))
		add("POST", "/grant", "member", "owner", fixed(object{"account": account}))
		add("POST", "/revoke", "delegated", "owner", fixed(object{"account": account}))
		add("POST", "/billing/authorize", "owner", "owner", fixed(object{"revision": 2, "reference": "another", "cents": 100}))
		add("POST", "/billing/settle", "owner", "owner", func(_ string, s checkSpace) object {
			return object{"revision": 2, "payment": s.payment, "reference": "capture", "kind": "capture", "cents": 100}
		})
		add("POST", "/billing/activate", "owner", "owner", func(_ string, s checkSpace) object {
			return object{"revision": 2, "payment": s.payment, "reference": "activate"}
		})
		add("POST", "/billing/subscription", "owner", "owner", fixed(object{"revision": 2, "plan": "team", "status": "active"}))
	}
	return rules
}

func builtinRead(pattern string) string {
	if pattern == "/workspaces/:team" || pattern == "/api/workspaces/:team/issues" {
		return "member"
	}
	for _, root := range []string{"/workspaces/:team", "/api/workspaces/:team"} {
		suffix, ok := strings.CutPrefix(pattern, root)
		if !ok {
			continue
		}
		switch suffix {
		case "/members", "/issues/:issue", "/issues/:issue/comments":
			return "member"
		case "/admin", "/billing":
			return "manager"
		}
	}
	return ""
}

func (c *checker) bind(pkg string, own, peer checkSpace, rules map[string]writeRule) {
	c.stage = "loading preview.json samples"
	samples, err := readSamples(pkg)
	requireCheck(err == nil, "")
	var access object
	if val, exists := samples["access"]; exists {
		var ok bool
		access, ok = val.(object)
		requireCheck(ok, "Use an access object in preview.json.")
		delete(samples, "access")
	}
	custom := func(r *checkRoute) string {
		role := "owner"
		if val, exists := access[r.key]; exists {
			var ok bool
			role, ok = val.(string)
			requireCheck(ok && (role == "member" || role == "manager"), "Use member or manager for an access expectation.")
			delete(access, r.key)
		}
		c.custom[r.key] = role
		return role
	}
	for _, r := range c.reads {
		c.active = r
		r.access = builtinRead(r.pattern)
		if r.access == "" {
			r.access = custom(r)
		}
		const bad = "Use :team and supply the extra path parameters in preview.json."
		var params object
		if v, exists := samples[r.pattern]; exists {
			var ok bool
			params, ok = v.(object)
			requireCheck(ok, bad)
		}
		var ok bool
		r.target, ok = workspacePath(r.pattern, own.team, own.issue, params)
		requireCheck(ok, bad)
		r.peer, ok = workspacePath(r.pattern, peer.team, peer.issue, params)
		requireCheck(ok, bad)
		delete(samples, r.pattern)
	}
	for _, r := range c.writes {
		c.active = r
		if rule, ok := rules[r.key]; ok {
			_, exists := samples[r.key]
			requireCheck(!exists, "Do not replace a built-in write sample.")
			r.writeRule = rule
			r.target, _ = workspacePath(r.pattern, own.team, own.issue, nil)
			r.peer, _ = workspacePath(r.pattern, peer.team, peer.issue, nil)
		} else {
			const bad = "Use :team and provide a write sample keyed by method and pattern in preview.json."
			target, body, ok := sampleWrite(r.pattern, own.team, own.issue, samples[r.key])
			requireCheck(ok, bad)
			// The body is independent of the workspace. Rebind only the path.
			m := samples[r.key].(object)
			params, _ := m["params"].(object)
			r.peer, ok = workspacePath(r.pattern, peer.team, peer.issue, params)
			requireCheck(ok, bad)
			r.target, r.phase, r.access = target, "owner", custom(r)
			r.input = func(string, checkSpace) sampleBody { return body }
			delete(samples, r.key)
		}
	}
	c.active = nil
	requireCheck(len(samples) == 0, "Remove samples for unregistered routes.")
	requireCheck(len(access) == 0, "Each access expectation must name a new registered route by its exact method and pattern.")
}
