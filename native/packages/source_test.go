package packages

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

// Replace only the HTTPS transport. The CLI still parses the full response,
// stages real files, writes a lock, and restores them in a fresh vendor tree.
type transportFunc func(*http.Request) (*http.Response, error)

func (fn transportFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }
func githubFixture(t *testing.T, handler func(*http.Request) (*http.Response, error)) {
	t.Helper()
	old := client.Transport
	client.Transport = transportFunc(handler)
	t.Cleanup(func() { client.Transport = old })
}
func response(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body)), ContentLength: -1, Header: make(http.Header)}
}

func TestGitHubInstallAndRestoreUseOnlyPinnedPaths(t *testing.T) {
	p := fixture(t)
	sha := strings.Repeat("1", 40)
	api := "https://api.github.com/repos/owner/repo/git/trees/" + sha + "?recursive=1"
	raw := "https://raw.githubusercontent.com/owner/repo/" + sha + "/pkg/src/"
	installing := true
	lib := "mod text;"
	note := "notice"
	githubFixture(t, func(req *http.Request) (*http.Response, error) {
		switch req.URL.String() {
		case api:
			if !installing {
				t.Fatal("offline verify or pinned restore requested a tree")
			}
			return response(200, `{"truncated":false,"tree":[{"path":"pkg/BUILD.bazel","type":"blob","mode":"100644","size":6},{"path":"pkg/src/text","type":"tree","mode":"040000"},{"path":"pkg/src/lib.rt","type":"blob","mode":"100755","size":9},{"path":"pkg/src/text/note.rt","type":"blob","mode":"100644","size":6}]}`), nil
		case raw + "lib.rt":
			return response(200, lib), nil
		case raw + "text/note.rt":
			return response(200, note), nil
		default:
			t.Fatalf("unexpected request %s", req.URL)
			return nil, fmt.Errorf("unexpected request")
		}
	})
	p.ok("install", "notices", "github", "owner/repo", sha, "pkg")
	installing = false
	pin := p.get(locked)
	p.rm("hum_packages")
	note = "drift"
	p.bad("restore")
	p.absent("hum_packages")
	note = "notice"
	p.ok("restore")
	p.ok("verify")
	if p.get(installed+"/src/text/note.rt") != note || p.get(locked) != pin {
		t.Fatal("restore did not preserve pin")
	}
}
func TestGitHubRejectsRedirectsIncompleteTreesAndOversize(t *testing.T) {
	p := fixture(t)
	sha := strings.Repeat("2", 40)
	var mode string
	githubFixture(t, func(req *http.Request) (*http.Response, error) {
		if req.URL.Scheme != "https" {
			t.Fatal(req.URL)
		}
		switch req.URL.Host {
		case "api.github.com":
			switch mode {
			case "redirect":
				r := response(302, "")
				r.Header.Set("Location", "https://elsewhere.invalid/")
				return r, nil
			case "partial":
				return response(200, `{"truncated":true,"tree":[]}`), nil
			case "link":
				return response(200, `{"truncated":false,"tree":[{"path":"src/lib.rt","type":"blob","mode":"120000","size":2}]}`), nil
			default:
				return response(200, `{"truncated":false,"tree":[{"path":"src/lib.rt","type":"blob","mode":"100644","size":1}]}`), nil
			}
		case "raw.githubusercontent.com":
			if mode != "oversize" {
				t.Fatalf("unexpected module request: %s", mode)
			}
			return response(200, strings.Repeat("x", (1<<20)+1)), nil
		default:
			t.Fatal("followed redirect: ", req.URL)
			return nil, fmt.Errorf("unexpected request")
		}
	})
	for _, m := range []string{"partial", "link", "redirect", "oversize"} {
		mode = m
		p.bad("install", "notices", "github", "owner/repo", sha, ".")
		p.absent(locked)
		p.absent("hum_packages")
	}
}
