package objects

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

// S3 uses explicit credentials and path-style requests only. The operator
// supplies an existing private bucket; Hum never changes ACLs or bucket policy.
type S3 struct {
	Endpoint        string `json:"endpoint"`
	Bucket          string `json:"bucket"`
	Region          string `json:"region"`
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
	SessionToken    string `json:"sessionToken,omitempty"`
}

type s3Client struct {
	origin, bucket, region string
	creds                  aws.Credentials
	signer                 *v4.Signer
	http                   *http.Client
}

var (
	label     = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	region    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	accessKey = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
	etag      = regexp.MustCompile(`^"[\x21\x23-\x7e]{1,256}"$`)
)

func dnsName(s string) bool {
	if len(s) > 253 {
		return false
	}
	for l := range strings.SplitSeq(s, ".") {
		if !label.MatchString(l) {
			return false
		}
	}
	return true
}
func token(s string, limit int) bool {
	if len(s) == 0 || len(s) > limit {
		return false
	}
	for _, r := range s {
		if r < 0x21 || r > 0x7e {
			return false
		}
	}
	return true
}
func newS3(c S3) (*s3Client, error) {
	invalid := errors.New("invalid S3 configuration")
	u, err := url.Parse(c.Endpoint)
	if err != nil {
		return nil, invalid
	}
	host := u.Hostname()
	origin := u.Scheme + "://" + u.Host
	if (c.Endpoint != origin && c.Endpoint != origin+"/") || u.User != nil || (!dnsName(host) && net.ParseIP(host) == nil) || (u.Scheme != "https" && !(u.Scheme == "http" && host == "127.0.0.1")) || strings.HasSuffix(u.Host, ":") {
		return nil, invalid
	}
	if port := u.Port(); port != "" {
		p, err := strconv.ParseUint(port, 10, 16)
		if err != nil || p == 0 {
			return nil, invalid
		}
	}
	if len(c.Bucket) < 3 || len(c.Bucket) > 63 || !dnsName(c.Bucket) || net.ParseIP(c.Bucket) != nil || !region.MatchString(c.Region) || !accessKey.MatchString(c.AccessKeyID) || !token(c.SecretAccessKey, 256) || (c.SessionToken != "" && !token(c.SessionToken, 8192)) {
		return nil, invalid
	}
	// Do not use environment proxies, ambient AWS credentials, redirects or
	// compression. No signed request leaves the single configured origin.
	transport := &http.Transport{Proxy: nil, DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}, TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 15 * time.Second, IdleConnTimeout: 30 * time.Second, DisableCompression: true, MaxResponseHeaderBytes: 16 << 10, MaxIdleConnsPerHost: 4}
	client := &http.Client{Transport: transport, Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &s3Client{origin: origin, bucket: c.Bucket, region: c.Region, creds: aws.Credentials{AccessKeyID: c.AccessKeyID, SecretAccessKey: c.SecretAccessKey, SessionToken: c.SessionToken}, signer: v4.NewSigner(), http: client}, nil
}

const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

func (c *s3Client) path(key string) string { return "/" + c.bucket + "/hum-edge/v1/" + key }
func (c *s3Client) request(ctx context.Context, method, path string, h http.Header, body io.Reader, size int64, digest string) (*http.Response, error) {
	r, err := http.NewRequestWithContext(ctx, method, c.origin+path, body)
	if err != nil {
		return nil, unavailable
	}
	r.ContentLength = size
	if h != nil {
		r.Header = h
	}
	r.Header.Set("X-Amz-Content-Sha256", digest)
	if err = c.signer.SignHTTP(ctx, c.creds, r, digest, "s3", c.region, time.Now()); err != nil {
		return nil, unavailable
	}
	res, err := c.http.Do(r)
	if err != nil {
		return nil, unavailable
	}
	return res, nil
}

const nameHeader = "X-Amz-Meta-Hum-Name"

func (c *s3Client) put(ctx context.Context, key, name string, f io.ReaderAt, size int64, digest string) error {
	h := make(http.Header)
	h.Set("If-None-Match", "*")
	h.Set("Content-Type", binaryType)
	h.Set(nameHeader, base64.RawURLEncoding.EncodeToString([]byte(name)))
	var body io.Reader
	if size != 0 {
		body = io.NewSectionReader(f, 0, size)
	}
	res, err := c.request(ctx, "PUT", c.path(key), h, body, size, digest)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == 412 || res.StatusCode == 409 {
		return conflict
	}
	if res.StatusCode != 200 || len(res.Header.Values("ETag")) != 1 || !etag.MatchString(res.Header.Get("ETag")) || res.ContentLength > 0 || len(res.Header.Values("Content-Encoding")) != 0 {
		return unavailable
	}
	if n, err := io.CopyN(io.Discard, res.Body, 1); n != 0 || err != io.EOF {
		return unavailable
	}
	return nil
}
func (c *s3Client) get(ctx context.Context, method, key string) (object, error) {
	res, err := c.request(ctx, method, c.path(key), nil, nil, 0, emptyHash)
	if err != nil {
		return object{}, err
	}
	if res.StatusCode == 403 || res.StatusCode == 404 {
		res.Body.Close()
		return object{}, missing
	}
	encoded := res.Header.Get(nameHeader)
	if res.StatusCode != 200 || res.ContentLength < 0 || res.ContentLength > maxPayload || len(res.Header.Values("Content-Encoding")) != 0 || len(res.Header.Values("Content-Range")) != 0 || len(res.Header.Values("Content-Type")) != 1 || res.Header.Get("Content-Type") != binaryType || len(res.Header.Values(nameHeader)) != 1 || len(encoded) > 340 {
		res.Body.Close()
		return object{}, unavailable
	}
	name, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || !safeName(string(name)) {
		res.Body.Close()
		return object{}, unavailable
	}
	return object{res.Body, string(name), res.ContentLength}, nil
}
