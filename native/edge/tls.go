package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"

	"hum/cli/keys"
)

type tlsFiles struct {
	CertFile string `json:"certFile"`
	KeyFile  string `json:"keyFile"`
}

func (f *tlsFiles) serverConfig() (*tls.Config, error) {
	certPEM, err := keys.Private(f.CertFile, 65536)
	if err != nil {
		return nil, errors.New("cannot read private TLS certificate file")
	}
	keyPEM, err := keys.Private(f.KeyFile, 65536)
	if err != nil {
		return nil, errors.New("cannot read private TLS key file")
	}
	defer clear(keyPEM)
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, errors.New("invalid TLS certificate and key pair")
	}
	// Check the served chain, validity period, loopback IP SAN, and server EKU
	// before opening the listener. Browsers still need their own trust anchor.
	opts := x509.VerifyOptions{DNSName: "127.0.0.1", Roots: x509.NewCertPool(), Intermediates: x509.NewCertPool()}
	for i, der := range pair.Certificate {
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return nil, errors.New("invalid TLS certificate chain")
		}
		if i == 0 {
			pair.Leaf = cert
		}
		if i == len(pair.Certificate)-1 {
			opts.Roots.AddCert(cert)
		} else if i > 0 {
			opts.Intermediates.AddCert(cert)
		}
	}
	if _, err := pair.Leaf.Verify(opts); err != nil {
		return nil, errors.New("TLS certificate is not valid for serving 127.0.0.1")
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}, nil
}

func (g *gateway) serveListener(s *http.Server, l net.Listener) error {
	if g.tlsConfig != nil {
		s.TLSConfig = g.tlsConfig
		return s.ServeTLS(l, "", "")
	}
	return s.Serve(l)
}
