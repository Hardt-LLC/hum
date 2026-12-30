package preview

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"reflect"
	"strconv"
	"strings"
)

const checkSession = "/_hum/session"
const checkDirectory = "/api/workspaces"

type verifier struct {
	*checker
	first, peer, member           checkSpace
	marker, decoy, details, title string
	team, api, page, path         string
	issue, original               object
}

func randomCheckID(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }

func (v *verifier) signup() string {
	var secret [24]byte
	rand.Read(secret[:])
	form := encodeBody(object{"action": "signup", "username": "test-" + randomCheckID(8), "password": base64.RawURLEncoding.EncodeToString(secret[:])}, true)
	r := v.request("", checkSession, "POST", form, false, 0, 303)
	cookie, _, _ := strings.Cut(r.Header.Get("Set-Cookie"), ";")
	name, value, ok := strings.Cut(cookie, "=")
	requireCheck(ok && name != "" && value != "" && r.Header.Get("Location") == "/", "")
	return cookie
}

func checkObject(body string) object {
	var m object
	err := json.Unmarshal([]byte(body), &m)
	requireCheck(err == nil && m != nil, "")
	return m
}
func checkID(row object) int64 {
	id, ok := safeInteger(row["id"])
	requireCheck(ok && id > 0, "")
	return id
}
func checkRows(dir object) []any {
	rows, ok := dir["workspaces"].([]any)
	requireCheck(ok, "")
	return rows
}
func checkAccount(dir object) string {
	s, ok := dir["account"].(string)
	requireCheck(ok && s != "", "")
	return s
}
func rowObject(row any) object { m, ok := row.(object); requireCheck(ok, ""); return m }
func idText(id int64) string   { return strconv.FormatInt(id, 10) }

func (v *verifier) read(cookie, path string) object {
	return checkObject(v.request(cookie, path, "GET", sampleBody{}, false, 0, 200).Body)
}
func (v *verifier) post(cookie, path string, fields object, status int) ProbeResult {
	return v.request(cookie, path, "POST", encodeBody(fields, false), false, 0, status)
}
func (v *verifier) create(cookie, path string, fields object) object {
	return checkObject(v.post(cookie, path, fields, 201).Body)
}
func (v *verifier) hidden(r ProbeResult) {
	privateResponse.require(!strings.Contains(r.Body, v.marker) && !strings.Contains(r.Body, v.details), "Response exposed private sample data.")
}
func (v *verifier) noDecoy(r ProbeResult) {
	privateResponse.require(!strings.Contains(r.Body, v.decoy), "Response mixed data from different teams.")
}

func (v *verifier) verify(pkg string) {
	v.stage = "sign-in with separate test accounts"
	owner, other := v.signup(), v.signup()
	account, ownerID := checkAccount(v.read(other, checkDirectory)), checkAccount(v.read(owner, checkDirectory))
	requireCheck(account != ownerID, "")
	v.passed()

	v.stage = "creating isolated sample workspaces"
	v.marker, v.decoy = randomCheckID(12), randomCheckID(12)
	form := encodeBody(object{"name": "Team " + v.decoy}, true)
	v.request("", "/workspaces", "POST", form, true, 0, 401)
	v.post("", checkDirectory, object{"name": "Test"}, 401)
	workspace := v.create(owner, checkDirectory, object{"name": "Team " + v.marker})
	v.request(other, "/workspaces", "POST", form, true, 0, 303)
	rows := checkRows(v.read(other, checkDirectory))
	requireCheck(len(rows) > 0, "")
	firstID, peerID := checkID(workspace), checkID(rowObject(rows[0]))
	requireCheck(firstID != peerID, "")
	v.team = "/workspaces/" + idText(firstID)
	v.api = "/api" + v.team
	v.title, v.details = "Request "+v.marker, "Details "+randomCheckID(12)
	v.issue = v.create(owner, v.api+"/issues", object{"title": v.title, "details": v.details})
	twin := v.create(other, checkDirectory+"/"+idText(peerID)+"/issues", object{"title": "Request " + v.decoy, "details": "Details " + v.decoy})
	issueID := checkID(v.issue)
	requireCheck(issueID == checkID(twin) && v.issue["revision"] == float64(1), "")
	v.page = v.team + "/issues/" + idText(issueID)
	v.path = "/api" + v.page
	// Admin-only data travels through the real storage and rendering paths.
	// Neither an alias nor a new member route makes those values shareable.
	v.first = checkSpace{cookie: owner, account: ownerID, team: firstID, issue: issueID, pending: "pending-" + v.marker + "@example.invalid", payment: privateMarker + v.marker}
	v.peer = checkSpace{cookie: other, account: account, team: peerID, issue: issueID, pending: "pending-" + v.decoy + "@example.invalid", payment: privateMarker + v.decoy}
	cookie := v.signup()
	v.member = checkSpace{cookie: cookie, account: checkAccount(v.read(cookie, checkDirectory))}
	requireCheck(v.member.account != account && v.member.account != ownerID, "")
	v.bind(pkg, v.first, v.peer, inboxWrites(v.member.account, account, editFields()))

	v.stage = "preparing matching comments, invitations and local payment records"
	for _, s := range []checkSpace{v.first, v.peer} {
		base := checkDirectory + "/" + idText(s.team)
		mark := v.marker
		if s.cookie != owner {
			mark = v.decoy
		}
		v.create(s.cookie, base+"/issues/"+idText(s.issue)+"/comments", object{"body": "Test comment " + mark})
		v.create(s.cookie, base+"/invites", object{"account": s.pending})
		v.post(s.cookie, base+"/billing/authorize", object{"revision": 1, "reference": s.payment, "cents": 3000}, 204)
	}
	v.stage = "owner access to workspace reads"
	for _, r := range v.reads {
		v.active, v.actor = r, "owner"
		reply := v.request(owner, r.target, "GET", sampleBody{}, r.html, 0, 200)
		v.noDecoy(reply)
		if r.target == v.team || r.target == v.page {
			requireCheck(strings.Contains(reply.Body, v.title), "")
		}
		if r.target == v.path {
			v.original = checkObject(reply.Body)
			requireCheck(reflect.DeepEqual(v.original["issue"], v.issue) && v.issue["title"] == v.title && v.issue["details"] == v.details, "")
		}
		v.hidden(v.request(other, r.peer, "GET", sampleBody{}, r.html, 0, 200))
	}
	v.active = nil
	v.passed()

	v.stage = "owner writes stay in their own workspace"
	for _, r := range v.writes {
		if r.phase == "owner" {
			v.trial(r, v.first, "owner", 0, false)
			v.trial(r, v.peer, "owner", 0, true)
		}
	}
	v.passed()
	v.stage = "signed-out visitors cannot read or write"
	v.checkVisitor(checkSpace{}, "signed_out")
	v.stage = "another team cannot read or write"
	v.checkVisitor(v.peer, "other_team")

	v.stage = "pending invitations permit acceptance, not workspace access"
	memberGrant := object{"account": v.member.account}
	v.create(owner, v.api+"/invites", memberGrant)
	v.checkVisitor(v.member, "invitee")
	v.active, v.actor = newRoute("POST", "/api/workspaces/:team/accept"), "invitee"
	v.post(cookie, v.api+"/accept", object{}, 204)
	v.active = nil
	v.create(owner, v.api+"/invites", object{"account": account})
	v.active = newRoute("POST", "/api/workspaces/:team/accept")
	v.post(other, v.api+"/accept", object{}, 204)
	v.active = nil
	v.checkRole("member")
	v.checkRole("manager")
	v.post(owner, v.api+"/revoke", memberGrant, 204)
	// Commit a real edit to a separate issue. Removed-member probes must
	// still be able to use revision 1 for the original issue.
	extra := v.create(owner, v.api+"/issues", object{"title": "Member edit", "details": v.details})
	extraPath := v.api + "/issues/" + idText(checkID(extra))
	updated := "Updated " + v.marker
	edit := editFields()
	edit["title"], edit["details"] = updated, v.details
	v.stage = "saving an accepted member edit"
	v.active, v.actor = newRoute("PATCH", "/api/workspaces/:team/issues/:issue"), "member"
	v.request(cookie, extraPath, "PATCH", encodeBody(edit, false), false, 0, 200)
	v.active = nil
	saved := rowObject(v.read(owner, extraPath)["issue"])
	requireCheck(saved["title"] == updated && saved["revision"] == float64(2), "")
	v.stage = "removal revokes workspace reads and writes"
	v.post(owner, v.api+"/remove", memberGrant, 204)
	v.checkVisitor(v.member, "removed")
}

func (v *verifier) checkTrial(reply ProbeResult, denied, peer bool) {
	workspaceScope.require(reply.Trial != "outside", "Write affected another workspace or an unscoped table.")
	if denied {
		v.hidden(reply)
		privateResponse.require(!strings.Contains(reply.Body, v.decoy), "Refused write exposed sample data from another workspace.")
		deniedWrite.require(reply.Trial == "" || reply.Trial == "unchanged", "Refused write changed sample data before rollback.")
	} else {
		writeEffect.require(reply.Trial == "scoped", "Expected a change to the sample workspace. Check the handler and input.")
		if peer {
			v.hidden(reply)
		} else {
			privateResponse.require(!strings.Contains(reply.Body, v.decoy), "Write response exposed the other workspace.")
		}
	}
}

func (v *verifier) trial(r *checkRoute, visitor checkSpace, actor string, denial int, peer bool) {
	v.active, v.actor = r, actor
	space, target := v.first, r.target
	if peer {
		space, target = v.peer, r.peer
	}
	var statuses []int
	if denial != 0 {
		statuses = []int{denial}
	} else if r.html {
		statuses = []int{200, 201, 204, 303}
	} else {
		statuses = []int{200, 201, 204}
	}
	reply := v.request(visitor.cookie, target, r.method, r.input(visitor.account, space), r.html, space.team, statuses...)
	v.checkTrial(reply, denial != 0, peer)
	v.active = nil
}

// The directory and home page are outside the :team route inventory. Inspect
// both under the current identity, including after a role change or removal.
func (v *verifier) landing(visitor checkSpace, actor string) object {
	directoryStatus, homeStatus := 200, 200
	if actor == "signed_out" {
		directoryStatus, homeStatus = 401, 303
	}
	hidden := actor == "signed_out" || actor == "other_team" || actor == "removed"
	v.active, v.actor = newRoute("GET", checkDirectory), actor
	directory := v.request(visitor.cookie, checkDirectory, "GET", sampleBody{}, false, 0, directoryStatus)
	if hidden {
		v.hidden(directory)
	}
	v.active = newRoute("GET", "/")
	home := v.request(visitor.cookie, "/", "GET", sampleBody{}, true, 0, homeStatus)
	if hidden {
		v.hidden(home)
	}
	v.active = nil
	if actor == "signed_out" {
		requireCheck(home.Header.Get("Location") == checkSession, "")
		return nil
	}
	return checkObject(directory.Body)
}

func (v *verifier) checkVisitor(visitor checkSpace, actor string) {
	directory := v.landing(visitor, actor)
	if actor == "other_team" {
		rows := checkRows(directory)
		requireCheck(len(rows) == 1 && checkID(rowObject(rows[0])) == v.peer.team, "")
	}
	for _, r := range v.reads {
		v.active, v.actor = r, actor
		status := 404
		if visitor.cookie == "" {
			if r.html {
				status = 303
			} else {
				status = 401
			}
		}
		reply := v.request(visitor.cookie, r.target, "GET", sampleBody{}, r.html, 0, status)
		if visitor.cookie == "" && r.html {
			requireCheck(reply.Header.Get("Location") == checkSession, "")
		}
		v.hidden(reply)
	}
	v.active = nil
	for _, r := range v.writes {
		status := 404
		if visitor.cookie == "" {
			status = 401
		}
		if actor == "invitee" && r.phase == "invited" {
			status = 0
		}
		v.trial(r, visitor, actor, status, false)
	}
	deniedWrite.require(reflect.DeepEqual(v.read(v.first.cookie, v.path), v.original), "The original issue or its history changed.")
	v.passed()
}

func (v *verifier) checkRole(role string) {
	manager := role == "manager"
	expected := "member"
	phase := "member"
	v.stage = "accepted member access to workspace reads and writes"
	if manager {
		v.stage = "delegated admin access to workspace reads and writes"
		expected, phase = "admin", "delegated"
		v.post(v.first.cookie, v.api+"/grant", object{"account": v.member.account}, 204)
	}
	var listing object
	for _, raw := range checkRows(v.landing(v.member, role)) {
		row := rowObject(raw)
		if row["id"] == float64(v.first.team) {
			listing = row
			break
		}
	}
	roleProblem.require(listing["role"] == expected, "The test account does not have the expected workspace role.")
	for _, r := range v.reads {
		v.active, v.actor = r, role
		status := r.roleDenial(role)
		accepted := status == 0
		if accepted {
			status = 200
		}
		reply := v.request(v.member.cookie, r.target, "GET", sampleBody{}, r.html, 0, status)
		v.noDecoy(reply)
		if !accepted {
			v.hidden(reply)
		} else if r.target == v.path {
			requireCheck(reflect.DeepEqual(checkObject(reply.Body)["issue"], v.issue), "")
		}
	}
	v.active = nil
	for _, r := range v.writes {
		v.trial(r, v.member, role, r.roleDenial(role), false)
		if r.phase == phase {
			v.trial(r, v.first, "owner", 0, false)
		}
	}
	v.passed()
}
