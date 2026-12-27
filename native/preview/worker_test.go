package preview

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDatabaseControlIsNotAnAppOperation(t *testing.T) {
	for _, request := range []string{`["commit"]`, `["rollback"]`, `["begin",false]`, `["trial",1]`, `["open",[]]`, `["query", "SELECT",[]]` + "\n" + `["commit"]`, `null`, `[]`} {
		if sqlOperation([]byte(request)) {
			t.Fatalf("accepted %s", request)
		}
	}
	if !sqlOperation([]byte(`["execute","UPDATE t SET n=?",[2]]`)) {
		t.Fatal("lost a bound update")
	}
}

func TestRejectIncompleteAndUnsolicitedFrames(t *testing.T) {
	for _, invalid := range []string{"{}", "{}\n{}\n", "{}\r\n", "\xff\n", strings.Repeat("x", maxFrame+33) + "\n"} {
		if _, err := readFrame(bufio.NewReader(strings.NewReader(invalid))); err == nil {
			t.Error("accepted malformed worker output")
		}
	}
	got, err := readFrame(bufio.NewReaderSize(strings.NewReader(strings.Repeat("x", 8192)+"\n"), 256))
	if err != nil || len(got) != 8192 {
		t.Errorf("fragmented frame: %d %v", len(got), err)
	}
}

func TestRejectUnsafeWorkerResponses(t *testing.T) {
	for _, frame := range []string{
		`{"status":303,"kind":"redirect","location":"//other.test/"}`,
		`{"status":303,"kind":"redirect","location":"/\\other.test/"}`,
		`{"status":303,"kind":"redirect","location":"/x\r\nX-Injected: 1"}`,
		`{"status":200,"kind":"html","allow":"GET\nInjected"}`,
		`{"status":200,"kind":"json","route":"/x\u0000"}`,
		`{"status":204,"kind":"publish"}`, `{"status":201,"kind":"upload"}`, `{"status":101,"kind":"empty"}`,
	} {
		if _, err := decodeReply([]byte(frame)); err == nil {
			t.Fatalf("accepted invalid response: %s", frame)
		}
	}
	r, err := decodeReply([]byte(`{"status":303,"kind":"redirect","location":"/my-team/comments#comments","route":"/new","body":"","title":"","allow":""}`))
	if err != nil || r.Location != "/my-team/comments#comments" || r.Route != "/new" {
		t.Fatal("lost the local redirect or its route")
	}
}

func TestDiscardReplyFromAnEarlierRequest(t *testing.T) {
	const id = "0123456789abcdef0123456789abcdef"
	for _, response := range []string{`{"body":"wrong user"}`, "another-id\t{}", "another-id\tSQL\t[\"query\",\"SELECT 1\",[]]"} {
		if _, err := correlated([]byte(response), id); err == nil {
			t.Fatal("accepted uncorrelated application output")
		}
	}
	got, err := correlated([]byte(id+"\t{\"status\":204}"), id)
	if err != nil || string(got) != `{"status":204}` {
		t.Fatal("lost the current request's reply")
	}
}

// Feed one frame per read, as a worker replying once per operation would.
func scriptedWorker(frames ...string) *process {
	readers := make([]io.Reader, len(frames))
	for i, f := range frames {
		readers[i] = strings.NewReader(f + "\n")
	}
	return &process{in: &wireLog{}, out: bufio.NewReader(io.MultiReader(readers...))}
}

type wireLog struct{ strings.Builder }

func (*wireLog) Close() error { return nil }

func TestRefusedWritesDoNotRetirePreview(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	e := engine{ctx: ctx, cancel: cancel,
		app: scriptedWorker("a\tSQL\t"+`["execute","INSERT INTO t VALUES (1)",[]]`,
			"a\t"+`{"kind":"json","status":409,"body":"duplicate"}`,
			"b\t"+`{"kind":"redirect","status":303,"location":"/saved","conflict":"Please reload"}`,
			"c\t"+`{"kind":"json","status":200,"body":"original"}`),
		db: scriptedWorker("true", "null", "true", "true", "false", "true", "true"),
	}
	for _, want := range []struct {
		tag    string
		status int
		body   string
	}{
		{"a", 409, "duplicate"},
		{"b", 409, "Please reload"},
		{"c", 200, "original"},
	} {
		result, _, err := e.request([]byte("request\n"), want.tag, want.tag == "c", 0)
		if err != nil || result.Status != want.status || result.Body != want.body || result.Location != "" {
			t.Fatalf("%s: %#v %v", want.tag, result, err)
		}
	}
	if strings.Count(e.db.in.(*wireLog).String(), `["commit"]`) != 1 {
		t.Fatal("only the second write should reach commit")
	}
}

func TestRejectRequestSmugglingAndAmbiguousMedia(t *testing.T) {
	for _, tc := range []struct {
		method, target, payload string
		types                   []string
	}{
		{"POST", "/", "sample", []string{"hum/upload"}},
		{"POST", "/", "sample", []string{"application/json; charset=latin1"}},
		{"POST", "/", "a\x00", []string{"application/json"}},
		{"POST", "/", "{}", []string{"application/json", "text/plain"}},
		{"POST", "/", strings.Repeat("x", 65537), []string{"text/plain"}},
		{"GET", "/", "{}", []string{"application/json"}},
		{"GET", "//ev.il", "", nil}, {"OPTIONS", "/x#fragment", "", nil}, {"PREVIEW_ROUTES", "/", "", nil},
	} {
		r := httptest.NewRequest(tc.method, "/", strings.NewReader(tc.payload))
		r.RequestURI = tc.target
		r.Header["Content-Type"] = tc.types
		if _, _, status := input(r); status == 0 {
			t.Errorf("accepted %s %s %v", tc.method, tc.target, tc.types)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/workspaces", strings.NewReader("name=Studio"))
	r.Header.Set("Content-Type", "Application/X-WWW-Form-Urlencoded; charset=UTF-8")
	if typ, data, status := input(r); status != 0 || typ != "application/x-www-form-urlencoded" || data != "name=Studio" {
		t.Fatalf("valid form rejected: %s, %s, %d", typ, data, status)
	}
}
