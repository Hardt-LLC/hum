package toolchain

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const (
	repository     = "martinshane/rattle-toolchain"
	manifestDigest = "sha256:31c9d8ccd5b2340cdeeaab08a767a8aa426a063632bd0c123c2c7d358234e137"
	manifestType   = "application/vnd.oci.image.manifest.v1+json"
)

type descriptor struct {
	Digest string
	Size   int64
}

func download(x *extractor) error {
	client := &http.Client{Timeout: 90 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 3 || req.URL.User != nil || req.URL.Scheme != "https" || (req.URL.Host != "ghcr.io" && req.URL.Host != "pkg-containers.githubusercontent.com") {
			return errors.New("unexpected GHCR redirect")
		}
		if req.URL.Host != "ghcr.io" {
			req.Header.Del("Authorization")
		}
		return nil
	}}
	m, err := object(client, "manifests/"+manifestDigest)
	if err != nil {
		return err
	}
	raw, err := io.ReadAll(io.LimitReader(m, 1<<20))
	m.Close()
	if err != nil {
		return err
	}
	if fmt.Sprintf("sha256:%x", sha256.Sum256(raw)) != manifestDigest {
		return fmt.Errorf("%w: image manifest", errIntegrity)
	}
	var manifest struct{ Layers []descriptor }
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return err
	}
	// The authenticated Linux/amd64 manifest has four gzip layers. Layers 0/1
	// are Ubuntu and apt; only 2/3 carry /opt/rattle, notices and Bazel.
	if len(manifest.Layers) != 4 {
		return errors.New("unexpected pinned image layout")
	}
	for _, d := range manifest.Layers[2:] {
		body, err := object(client, "blobs/"+d.Digest)
		if err != nil {
			return err
		}
		err = x.layer(body, d)
		body.Close()
		if err != nil {
			return err
		}
	}
	return x.finishLinks()
}

// Request a fresh anonymous pull-only token before each object: extraction can
// easily outlast a token's lifetime. Never consult a credential store.
func object(c *http.Client, resource string) (io.ReadCloser, error) {
	b, err := get(c, "https://ghcr.io/token?service=ghcr.io&scope=repository:"+repository+":pull", "")
	if err != nil {
		return nil, err
	}
	var auth struct{ Token string }
	err = json.NewDecoder(io.LimitReader(b, 64<<10)).Decode(&auth)
	b.Close()
	if err != nil {
		return nil, err
	}
	if auth.Token == "" {
		return nil, errors.New("GHCR did not issue an anonymous pull token")
	}
	return get(c, "https://ghcr.io/v2/"+repository+"/"+resource, auth.Token)
}

func get(c *http.Client, endpoint, bearer string) (io.ReadCloser, error) {
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("Cache-Control", "no-cache")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Accept", manifestType)
	}
	res, err := c.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("GHCR download: %w", err)
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, fmt.Errorf("GHCR download: HTTP %d", res.StatusCode)
	}
	return res.Body, nil
}
