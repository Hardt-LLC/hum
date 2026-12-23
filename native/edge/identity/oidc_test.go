package identity

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"golang.org/x/oauth2"
)

func TestOIDCVerifiedLocalTLS(t *testing.T) {
	for _, origin := range []string{testOrigin, "https://127.0.0.1:8088"} {
		t.Run(origin, func(t *testing.T) { testOIDC(t, origin) })
	}
}

func testOIDC(t *testing.T, origin string) {
	// The fixture authorizes the same email for different subjects. Only the
	// explicitly mapped, signed subject may become a native principal.
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: privateKey}, (&jose.SignerOptions{}).WithHeader("kid", "fixture"))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	provider := httptest.NewTLSServer(mux)
	t.Cleanup(provider.Close)
	jsonResponse := func(w http.ResponseWriter, data any) {
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(data); err != nil {
			t.Error(err)
		}
	}
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		jsonResponse(w, map[string]any{"issuer": provider.URL, "authorization_endpoint": provider.URL + "/authorize", "token_endpoint": provider.URL + "/token", "jwks_uri": provider.URL + "/keys", "id_token_signing_alg_values_supported": []string{"RS256"}})
	})
	mux.HandleFunc("GET /keys", func(w http.ResponseWriter, r *http.Request) {
		jsonResponse(w, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &privateKey.PublicKey, KeyID: "fixture", Algorithm: "RS256", Use: "sig"}}})
	})
	type grant struct{ mode, challenge, nonce, redirect string }
	var mu sync.Mutex
	grants := map[string]grant{}
	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("response_type") != "code" || q.Get("client_id") != "hum-test" || q.Get("redirect_uri") != origin+"/_hum/edge/callback" {
			http.Error(w, "invalid authorization request", 400)
			return
		}
		code := rand.Text()
		mu.Lock()
		grants[code] = grant{r.Header.Get("X-Fixture-Scenario"), q.Get("code_challenge"), q.Get("nonce"), q.Get("redirect_uri")}
		mu.Unlock()
		http.Redirect(w, r, q.Get("redirect_uri")+"?"+url.Values{"code": {code}, "state": {q.Get("state")}}.Encode(), 302)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		code := r.PostFormValue("code")
		mu.Lock()
		g, exists := grants[code]
		delete(grants, code)
		mu.Unlock()
		client, secret, ok := r.BasicAuth()
		sum := sha256.Sum256([]byte(r.PostFormValue("code_verifier")))
		if !exists || !ok || client != "hum-test" || secret != "fixture-secret" || r.PostFormValue("grant_type") != "authorization_code" || base64.RawURLEncoding.EncodeToString(sum[:]) != g.challenge || r.PostFormValue("redirect_uri") != g.redirect {
			http.Error(w, "invalid exchange", 400)
			return
		}
		claims := map[string]any{"iss": provider.URL, "sub": "fixed-subject", "aud": "hum-test", "exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix(), "nonce": g.nonce, "email": "alice", "email_verified": true, "roles": []string{"admin"}}
		mode := g.mode
		switch mode {
		case "wrong-subject":
			claims["sub"] = "unmapped-subject"
		case "wrong-nonce":
			claims["nonce"] = "unrelated"
		case "wrong-audience":
			claims["aud"] = "another-client"
		case "wrong-party":
			claims["aud"] = []string{"hum-test", "other"}
			claims["azp"] = "other"
		case "expired":
			claims["exp"] = time.Now().Add(-time.Minute).Unix()
		}
		b, err := json.Marshal(claims)
		if err != nil {
			t.Error(err)
			return
		}
		signed, err := signer.Sign(b)
		if err != nil {
			t.Error(err)
			return
		}
		jwt, err := signed.CompactSerialize()
		if err != nil {
			t.Error(err)
			return
		}
		if mode == "bad-signature" {
			parts := strings.Split(jwt, ".")
			parts[2] = base64.RawURLEncoding.EncodeToString(make([]byte, 256))
			jwt = strings.Join(parts, ".")
		}
		jsonResponse(w, map[string]any{"access_token": "test-access", "token_type": "Bearer", "id_token": jwt})
	})
	ctx := context.WithValue(context.Background(), oauth2.HTTPClient, provider.Client())
	conf := Config{Directory: privateDir(t), OIDC: &OIDC{Issuer: provider.URL, ClientID: "hum-test", ClientSecret: "fixture-secret", Subjects: map[string]string{"fixed-subject": "first-owner"}}}
	s, err := New(ctx, conf, origin, map[string]string{"alice": "first-owner"})
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"wrong-subject", "wrong-nonce", "wrong-audience", "wrong-party", "expired", "bad-signature", "success"} {
		t.Run(mode, func(t *testing.T) {
			start := serve(t, s, request("POST", "oidc", origin, nil), 303)
			link, err := url.Parse(start.Header().Get("Location"))
			if err != nil {
				t.Fatal(err)
			}
			auth := link.Query()
			if link.Scheme+"://"+link.Host+link.Path != provider.URL+"/authorize" || auth.Get("state") == "" || auth.Get("nonce") == "" || auth.Get("code_challenge_method") != "S256" || auth.Get("code_challenge") == "" || auth.Get("scope") != "openid" || auth.Get("redirect_uri") != origin+"/_hum/edge/callback" {
				t.Fatal("incorrect OIDC authorization request")
			}
			cookies := start.Result().Cookies()
			if len(cookies) != 1 || cookies[0].Secure != strings.HasPrefix(origin, "https:") || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode || cookies[0].Path != "/_hum/edge/callback" || cookies[0].Value == auth.Get("state") {
				t.Fatal("flow must bind a distinct callback-only browser secret")
			}
			authorize, err := http.NewRequest(http.MethodGet, link.String(), nil)
			if err != nil {
				t.Fatal(err)
			}
			authorize.Header.Set("X-Fixture-Scenario", mode)
			browser := &http.Client{Transport: provider.Client().Transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, err := browser.Do(authorize)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			redirect, err := resp.Location()
			if resp.StatusCode != 302 || err != nil {
				t.Fatalf("provider did not authorize: %v", err)
			}
			path := "callback?" + redirect.RawQuery
			serve(t, s, request("GET", path, "", nil), 401)
			r := request("GET", path, "", nil, cookies[0])
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			status := 401
			if mode == "success" {
				status = 200
			}
			w := serve(t, s, r, status)
			user, valid := "", false
			for _, c := range w.Result().Cookies() {
				if c.Secure != strings.HasPrefix(origin, "https:") {
					t.Fatal("wrong Secure attribute on callback cookie")
				}
				if c.MaxAge >= 0 {
					user, valid = s.User(request("GET", "account", "", nil, c))
				}
			}
			if valid != (mode == "success") || valid && user != "alice" {
				t.Fatal("wrong authentication decision")
			}
			serve(t, s, request("GET", path, "", nil, cookies[0]), 401)
		})
	}
	if _, err := New(ctx, conf, origin, map[string]string{"alice": "replacement-owner"}); err == nil {
		t.Fatal("OIDC subject followed a reassigned username")
	}
	conf.OIDC.Subjects["unknown"] = "disabled"
	if _, err := New(ctx, conf, origin, map[string]string{"alice": "first-owner"}); err == nil {
		t.Fatal("accepted OIDC mapping to disabled user")
	}
	conf.OIDC.Issuer = "http://127.0.0.1:1"
	delete(conf.OIDC.Subjects, "unknown")
	if _, err := New(ctx, conf, origin, map[string]string{"alice": "first-owner"}); err == nil {
		t.Fatal("accepted plaintext issuer")
	}
}
