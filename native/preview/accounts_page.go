package preview

import (
	"html/template"
	"net/http"
)

var accountPage = template.Must(template.New("account").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Account · Hum</title><link rel="stylesheet" href="/app.css">{{.Reload}}</head><body>
<main class="access">
{{if eq .Page "account"}}<header><small>Hum / Private server</small></header>
<h1>Your session</h1><p>Signed in as {{.Username}}</p>
<form class="add" method="post" action="/_hum/session"><a href="/">Back to app</a><button name="logout" value="1">Sign out</button></form>
{{else}}<header><small>Hum / Account</small></header>
<h1>{{if eq .Page "signup"}}Create account{{else}}Sign in{{end}}</h1>
{{if .Message}}<p role="status">{{.Message}}</p>{{end}}
<form method="post" action="/_hum/session"><input type="hidden" name="action" value="{{.Page}}">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" required aria-describedby="name-help"><small id="name-help">3–32 lowercase letters, numbers, hyphens or underscores. Start with a letter.</small>
<label for="password">{{if eq .Page "signup"}}New password{{else}}Password{{end}}</label><input id="password" name="password" type="password" autocomplete="{{if eq .Page "signup"}}new{{else}}current{{end}}-password" minlength="12" required aria-describedby="password-help"><small id="password-help">12–128 characters</small>
<button>{{if eq .Page "signup"}}Create account{{else}}Sign in{{end}}</button></form>
<p>{{if eq .Page "signup"}}<a href="/_hum/session">Back to account</a>{{else}}<a href="/_hum/session?signup">Create an account</a>{{end}}</p>
{{end}}</main></body></html>`))

func renderAccount(w http.ResponseWriter, status int, page, username, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	tag := reloadTag(w)
	w.WriteHeader(status)
	accountPage.Execute(w, struct {
		Page, Username, Message string
		Reload                  template.HTML
	}{page, username, message, tag})
}
