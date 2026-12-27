package preview

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Some platforms expose the system temporary directory through a symlink.
// Use its physical path so individual fixtures isolate the intended boundary.
func sampleDir(t *testing.T) string {
	t.Helper()
	p, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestSampleDocumentIsUnambiguous(t *testing.T) {
	for _, text := range []string{
		`{"a":{},"\u0061":{}}`, `{"a":{"json":{"body":"shown","b\u006fdy":"hidden"}}}`,
		`{} {}`, `null`, `[]`, `{"body":"\ud800"}`, `{"body":"\udc00"}`, "{\"body\":\"\xff\"}",
		strings.Repeat(" ", 65536) + `{}`,
	} {
		dir := sampleDir(t)
		if err := os.WriteFile(filepath.Join(dir, "preview.json"), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readSamples(dir); err == nil {
			t.Fatal("accepted ambiguous or unusable sample document")
		}
	}
	dir := sampleDir(t)
	if err := os.WriteFile(filepath.Join(dir, "preview.json"), []byte(`{"route":{"json":{"body":"\ud83d\ude03 \\ud800"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSamples(dir); err != nil {
		t.Fatal(err)
	}
}

func TestSamplesDoNotFollowLinks(t *testing.T) {
	dir := sampleDir(t)
	outside := filepath.Join(sampleDir(t), "outside")
	if err := os.WriteFile(outside, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "preview.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := readSamples(dir); err == nil {
		t.Fatal("followed external preview.json")
	}
	link := filepath.Join(sampleDir(t), "link")
	parent := sampleDir(t)
	if err := os.Mkdir(filepath.Join(parent, "app"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(parent, link); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{link, filepath.Join(link, "app"), parent + "/app/../app"} {
		if _, err := readSamples(path); err == nil {
			t.Fatal("accepted linked or traversing project")
		}
	}
}

func TestSampleCannotChooseTargetOrCredentials(t *testing.T) {
	const pattern = "/api/workspaces/:team/issues/:issue/reports/:month"
	for _, value := range []string{".", "..", "../admin", "%2f", "foo?team=2", "", "eyJfoo.eyJbar.sig"} {
		if _, ok := workspacePath(pattern, 1, 2, object{"month": value}); ok {
			t.Errorf("accepted path value %q", value)
		}
	}
	for _, key := range []string{"teamId", "workspace_id", "issue", "session", "myAPIKeyValue", "userOneTimeCode", "serverPasswordDigest", "requestAuthTOKEN", "SESSION_ID", "csrfToken_2"} {
		if _, _, ok := sampleWrite("/api/:team/save", 1, 2, object{"json": object{key: "ordinary"}}); ok {
			t.Errorf("accepted reserved field %q", key)
		}
	}
	for _, val := range []any{"note\nBearer abc.123\nother", "-----BEGIN RSA PRIVATE KEY-----", "https://user:pw@example.test", "eyJhead.eyJbody.sig", "hi\x00there", object{"nested": "not flat"}, float64(1 << 53)} {
		if _, _, ok := sampleWrite("/api/:team/save", 1, 2, object{"json": object{"note": val}}); ok {
			t.Errorf("accepted unsafe body %q", val)
		}
	}
	for _, pat := range []string{"//external/:team", "/:team/../admin"} {
		if _, ok := workspacePath(pat, 1, 2, nil); ok {
			t.Errorf("accepted unsafe pattern %q", pat)
		}
	}
	if _, ok := workspacePath("/:team/:month/:month", 1, 2, object{"month": "a", "extra": "b"}); ok {
		t.Fatal("duplicate capture masked unused field")
	}
	path, body, ok := sampleWrite(pattern, 5, 7, object{"params": object{"month": "2026-01"}, "form": object{"secretary": "Test & review"}})
	if !ok || path != "/api/workspaces/5/issues/7/reports/2026-01" || body.body != "secretary=Test+%26+review" {
		t.Fatal("safe scoped sample lost")
	}
}
