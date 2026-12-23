package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"hum/edge/identity"
)

func testCertificate(t *testing.T, dir string, ip net.IP) (*tlsFiles, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, IPAddresses: []net.IP{ip}}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	priv, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	f := &tlsFiles{CertFile: filepath.Join(dir, "tls.crt"), KeyFile: filepath.Join(dir, "tls.key")}
	if err = os.WriteFile(f.CertFile, cert, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(f.KeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: priv}), 0600); err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(cert)
	return f, pool
}

func TestPrivateHTTPSListener(t *testing.T) {
	backendPort := backend(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	c := edgeConfig(t, backendPort)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	c.Port = ln.Addr().(*net.TCPAddr).Port
	f, pool := testCertificate(t, filepath.Dir(c.KeyFile), net.IPv4(127, 0, 0, 1))
	c.TLS = f
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(c.KeyFile), "edge.json")
	if err = os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	c, err = load(path)
	if err != nil {
		t.Fatal(err)
	}
	g, err := newGateway(context.Background(), c)
	if err != nil {
		t.Fatal(err)
	}
	s := &http.Server{Handler: g}
	done := make(chan error, 1)
	go func() { done <- g.serveListener(s, ln) }()
	t.Cleanup(func() { s.Close(); <-done })
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Timeout: 3 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	origin := "https://" + ln.Addr().String()
	send := func(method, path, from string, values url.Values, cookie *http.Cookie, want int) *http.Response {
		t.Helper()
		r, err := http.NewRequest(method, origin+path, strings.NewReader(values.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		if from != "" {
			r.Header.Set("Origin", from)
		}
		if values != nil {
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		if cookie != nil {
			r.AddCookie(cookie)
		}
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("%s: %d %s", path, resp.StatusCode, b)
		}
		return resp
	}
	send("GET", "/readyz", "", nil, nil, 204)
	send("GET", edge+"metrics", "", nil, nil, 401)
	code, err := identity.Invite(c.Identity.Directory, g.principals["operator"].owner)
	if err != nil {
		t.Fatal(err)
	}
	form := url.Values{"user": {"operator"}, "password": {"a long private password"}, "invite": {code}}
	send("POST", edge+"signup", "http://"+ln.Addr().String(), form, nil, 403)
	send("POST", edge+"signup", origin, form, nil, 303)
	form.Del("invite")
	session := send("POST", edge+"login", origin, form, nil, 303).Cookies()
	if len(session) != 1 || !session[0].Secure || !session[0].HttpOnly || session[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("missing secure Strict session cookie")
	}
	send("GET", edge+"metrics", "", nil, session[0], 200)
	cleared := send("POST", edge+"logout", origin, url.Values{}, session[0], 303).Cookies()
	if len(cleared) != 1 || !cleared[0].Secure || cleared[0].MaxAge >= 0 {
		t.Fatal("logout must expire a secure cookie")
	}
	send("GET", edge+"metrics", "", nil, session[0], 401)
	resp, err := client.Get("http://" + ln.Addr().String() + "/livez")
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode < 400 {
			t.Fatal("TLS listener served plaintext")
		}
	}
}

func TestInvalidTLSDoesNotDowngrade(t *testing.T) {
	c := edgeConfig(t, backend(t, func(w http.ResponseWriter, r *http.Request) {}))
	dir := filepath.Dir(c.KeyFile)
	c.TLS, _ = testCertificate(t, dir, net.IPv4(192, 0, 2, 1))
	if _, err := newGateway(context.Background(), c); err == nil {
		t.Fatal("accepted certificate for another host")
	}
	c.TLS, _ = testCertificate(t, dir, net.IPv4(127, 0, 0, 1))
	if err := os.Chmod(c.TLS.KeyFile, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := newGateway(context.Background(), c); err == nil {
		t.Fatal("accepted a public private key")
	}
	c.TLS = nil
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "gateway.json")
	for _, bad := range []string{`"tls":null`, `"tls":{}`, `"tls":{"keyFile":"/tmp/key"}`, `"failover":null`, `"failover":{"standbyPort":1}`} {
		raw := append(bytes.Clone(b[:len(b)-1]), ","+bad+"}"...)
		if err = os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := load(path)
		if err == nil {
			_, err = newGateway(context.Background(), cfg)
		}
		if err == nil {
			t.Fatalf("did not refuse %s", bad)
		}
	}
}
