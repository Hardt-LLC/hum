package identity

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

type OIDC struct {
	Issuer       string            `json:"issuer"`
	ClientID     string            `json:"clientId"`
	ClientSecret string            `json:"clientSecret"`
	Subjects     map[string]string `json:"subjects"`
}

const flowTTL = 5 * time.Minute
const maxFlows = 64

type flow struct {
	browser, verifier, nonce string
	expires                  time.Time
}

type provider struct {
	issuer, authOrigin string
	subjects           map[string]string
	oauth              oauth2.Config
	verify             *oidc.IDTokenVerifier
	client             *http.Client
	mu                 sync.Mutex
	pending            map[string]flow
}

// Discovery, token exchange and key refresh all use the same bounded client.
// No redirects: in particular, a 307 must not resend the secret or PKCE verifier.
type limitedTransport struct{ http.RoundTripper }

func (t limitedTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := t.RoundTripper.RoundTrip(r)
	if err == nil {
		resp.Body = http.MaxBytesReader(nil, resp.Body, 1<<20)
	}
	return resp, err
}

func httpsURL(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	return u, err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && !strings.Contains(raw, "#") && !strings.ContainsAny(u.Host, ";'")
}

func newProvider(ctx context.Context, config OIDC, origin string, owners map[string]string) (*provider, error) {
	issuer, ok := httpsURL(config.Issuer)
	if !ok || issuer.RawQuery != "" || issuer.ForceQuery || strings.TrimSpace(config.ClientID) == "" || strings.TrimSpace(config.ClientSecret) == "" || len(config.Subjects) == 0 {
		return nil, errors.New("OIDC requires an HTTPS issuer, client ID, client secret and explicit subjects")
	}
	subjects := make(map[string]string, len(config.Subjects))
	for sub, id := range config.Subjects {
		subjects[sub] = owners[id]
		if len(sub) == 0 || len(sub) > 255 || subjects[sub] == "" {
			return nil, errors.New("invalid or disabled OIDC subject mapping")
		}
		for i := range len(sub) {
			if sub[i] < 0x20 || sub[i] > 0x7e {
				return nil, errors.New("invalid OIDC subject")
			}
		}
	}
	transport := http.DefaultTransport
	if custom, ok := ctx.Value(oauth2.HTTPClient).(*http.Client); ok && custom.Transport != nil {
		transport = custom.Transport
	}
	client := &http.Client{Transport: limitedTransport{transport}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	discovery, err := oidc.NewProvider(oidc.ClientContext(ctx, client), config.Issuer)
	if err != nil {
		return nil, errors.New("OIDC issuer discovery failed")
	}
	ep := discovery.Endpoint()
	auth, validAuth := httpsURL(ep.AuthURL)
	_, validToken := httpsURL(ep.TokenURL)
	var metadata struct {
		Keys string `json:"jwks_uri"`
	}
	if err := discovery.Claims(&metadata); err != nil {
		return nil, errors.New("invalid OIDC provider metadata")
	}
	if _, validKeys := httpsURL(metadata.Keys); !validAuth || !validToken || !validKeys {
		return nil, errors.New("OIDC authorization, token and key endpoints must use HTTPS")
	}
	return &provider{
		issuer: config.Issuer, authOrigin: "https://" + auth.Host, subjects: subjects, client: client,
		oauth:  oauth2.Config{ClientID: config.ClientID, ClientSecret: config.ClientSecret, RedirectURL: origin + prefix + "callback", Endpoint: ep, Scopes: []string{oidc.ScopeOpenID}},
		verify: discovery.Verifier(&oidc.Config{ClientID: config.ClientID}), pending: make(map[string]flow),
	}, nil
}

func (s *Service) flowCookie(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: s.cookie + "_flow", Value: value, Path: prefix + "callback", Secure: s.secure, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: age})
}

func (s *Service) startOIDC(w http.ResponseWriter, r *http.Request) {
	p := s.idp
	now := time.Now()
	state := randomToken()
	f := flow{browser: randomToken(), verifier: oauth2.GenerateVerifier(), nonce: randomToken(), expires: now.Add(flowTTL)}
	p.mu.Lock()
	for key, entry := range p.pending {
		if !now.Before(entry.expires) {
			delete(p.pending, key)
		}
	}
	if len(p.pending) >= maxFlows {
		p.mu.Unlock()
		http.Error(w, "Too many pending sign-ins. Try again later.", 429)
		return
	}
	p.pending[state] = f
	p.mu.Unlock()
	s.flowCookie(w, f.browser, int(flowTTL/time.Second))
	http.Redirect(w, r, p.oauth.AuthCodeURL(state, oidc.Nonce(f.nonce), oauth2.S256ChallengeOption(f.verifier)), 303)
}

func (p *provider) consume(state, browser string) (flow, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	f, ok := p.pending[state]
	if !ok || subtle.ConstantTimeCompare([]byte(f.browser), []byte(browser)) != 1 {
		return flow{}, false
	}
	delete(p.pending, state)
	return f, time.Now().Before(f.expires)
}

func (s *Service) callback(w http.ResponseWriter, r *http.Request) {
	deny := func() { http.Error(w, "Provider sign-in was not accepted. Start again from the sign-in page.", 401) }
	if len(r.URL.RawQuery) > maxForm {
		deny()
		return
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q["state"]) != 1 {
		deny()
		return
	}
	p := s.idp
	f, ok := p.consume(q.Get("state"), cookieValue(r, s.cookie+"_flow"))
	if !ok {
		deny()
		return
	}
	s.flowCookie(w, "", -1)
	if len(q["code"]) != 1 || q.Get("code") == "" || q.Has("error") || q.Has("iss") && (len(q["iss"]) != 1 || q.Get("iss") != p.issuer) {
		deny()
		return
	}
	ctx := oidc.ClientContext(r.Context(), p.client)
	token, err := p.oauth.Exchange(ctx, q.Get("code"), oauth2.VerifierOption(f.verifier))
	if err != nil {
		deny()
		return
	}
	raw, ok := token.Extra("id_token").(string)
	if !ok {
		deny()
		return
	}
	id, err := p.verify.Verify(ctx, raw)
	if err != nil || id.Issuer != p.issuer || id.Nonce != f.nonce {
		deny()
		return
	}
	var claims struct {
		AuthorizedParty *string `json:"azp"`
	}
	if err := id.Claims(&claims); err != nil || claims.AuthorizedParty != nil && *claims.AuthorizedParty != p.oauth.ClientID || len(id.Audience) != 1 && claims.AuthorizedParty == nil {
		deny()
		return
	}
	user, ok := p.subjects[id.Subject]
	if !ok || s.users[user] == "" {
		deny()
		return
	}
	if !s.issue(w, r, user) {
		http.Error(w, "Session limit reached. Try again later.", 429)
		return
	}
	// A same-origin link ends the cross-site navigation chain before the
	// application requires its Strict session cookie.
	s.page(w, "signed-in", user)
}
