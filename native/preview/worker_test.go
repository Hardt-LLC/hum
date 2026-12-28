package preview

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNativeWorkerConfinement(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("requires the Apple Silicon sandbox")
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	app, secret := filepath.Join(dir, "native app"), filepath.Join(dir, "private input")
	if err := os.WriteFile(secret, []byte("not for the worker"), 0600); err != nil {
		t.Fatal(err)
	}
	// The sibling is readable by this user. Only the sandbox should refuse
	// it. A loopback bind on an ephemeral port tests networking without traffic.
	cc := exec.Command("/usr/bin/cc", "-x", "c", "-", "-o", app)
	cc.Stdin = strings.NewReader(`#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static int denied(void) { return errno == EPERM || errno == EACCES; }
int main(void) {
    char input[4096], cwd[16];
    int inherited;
    if (scanf("%d%*c", &inherited) != 1 || !fgets(input, sizeof(input), stdin)) return 1;
    input[strcspn(input, "\n")] = 0;
    if (open(input, O_RDONLY) != -1 || !denied()) return puts("private read not denied");
    if (getenv("HUM_PRIVATE_TEST") || !getcwd(cwd, sizeof(cwd)) || strcmp(cwd, "/")) return puts("inherited host context");
    if (fcntl(inherited, F_GETFD) != -1 || errno != EBADF) return puts("unexpected descriptor");
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd >= 0) {
        struct sockaddr_in addr = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
        if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0 || !denied()) return puts("loopback bind not denied");
        close(fd);
    } else if (!denied()) return puts("unexpected socket error");
    pid_t child = fork();
    if (child == 0) _exit(0);
    if (child != -1 || !denied()) return puts("fork not denied");
    execl("/usr/bin/true", "true", (char *)NULL);
    if (!denied()) return puts("unexpected exec error");
    puts("confined");
    return 0;
}`)
	if out, err := cc.CombinedOutput(); err != nil {
		t.Fatalf("compile confinement probe: %v: %s", err, out)
	}
	// A launcher may itself have inherited a descriptor without close-on-exec.
	f, err := os.Open(secret)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	inherited, err := syscall.Dup(int(f.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(inherited)
	t.Setenv("HUM_PRIVATE_TEST", "must not be inherited")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd, err := (Starter{NativeApp: app}).appWorker(ctx, "native")
	if err != nil {
		t.Fatal(err)
	}
	p, err := startProcess(cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	got, err := p.exchange([]byte(fmt.Sprintf("%d\n%s\n", inherited, secret)))
	if err != nil || string(got) != "confined" {
		t.Fatalf("confinement probe: %q, %v", got, err)
	}
}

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
