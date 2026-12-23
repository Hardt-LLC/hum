package identity

import (
	_ "embed"
	"html/template"
	"net/http"
)

//go:embed style.css
var styles string

var forms = template.Must(template.New("identity").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{{.Title}} · Hum</title><link rel="stylesheet" href="/_hum/edge/style.css"></head>
<body><main><header>Hum</header><h1>{{.Title}}</h1>
{{if eq .Page "login"}}
<p>Use your native account to continue.</p>
<form method="post" action="/_hum/edge/login">
<label for="user">Username</label><input id="user" name="user" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="128">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button>Sign in</button></form>
{{if .OIDC}}<form method="post" action="/_hum/edge/oidc"><button class="secondary">Sign in with OpenID Connect</button></form>{{end}}
<p><a href="/_hum/edge/signup">Use an invitation</a></p>
{{else if eq .Page "signup"}}
<p>Use the username and invitation from your administrator.</p>
<form method="post" action="/_hum/edge/signup">
<label for="user">Username</label><input id="user" name="user" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="128">
<label for="invite">Invitation code</label><input id="invite" name="invite" type="password" autocomplete="off" spellcheck="false" required>
<label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" aria-describedby="hint" required><small id="hint">Use at least 12 characters (up to 1024 bytes).</small>
<button>Create account</button></form><p><a href="/_hum/edge/login">Back to sign in</a></p>
{{else if eq .Page "account"}}
<p>Signed in as <strong>{{.User}}</strong>. <a href="/">Open application</a></p>
<form method="post" action="/_hum/edge/logout"><button>Sign out</button></form>
<h2>Account security</h2><p>Sign out every browser session for this account, including this one.</p>
<form method="post" action="/_hum/edge/revoke"><button class="secondary">Sign out everywhere</button></form>
<details><summary>Change local password</summary><p>For accounts registered with an invitation. Changing your password signs out every session.</p>
<form method="post" action="/_hum/edge/password"><label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required>
<label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" aria-describedby="hint" required><small id="hint">Use at least 12 characters (up to 1024 bytes).</small><button>Change password</button></form></details>
{{else}}<p>Signed in as <strong>{{.User}}</strong>.</p><p><a href="/">Continue to application</a> · <a href="/_hum/edge/account">My account</a></p>{{end}}
</main></body></html>`))

func (s *Service) page(w http.ResponseWriter, page, user string) {
	title := "Signed in"
	switch page {
	case "login":
		title = "Sign in"
	case "signup":
		title = "Create account"
	case "account":
		title = "Your account"
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	forms.Execute(w, struct {
		Page, Title, User string
		OIDC              bool
	}{page, title, user, s.idp != nil})
}
