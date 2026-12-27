package preview

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const maxFrame = 2 << 20

var errWorker = errors.New("preview worker unavailable or invalid response")

// The Rattle worker can ask for bound SQL operations only. The host owns the
// separate SQLite process, migrations, transaction boundary and trial verdict.
type process struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Reader
}

func launcher(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "./hum", args...)
	// Never pass database, authentication, app overrides or arbitrary environment
	// variables to a launcher. Worker stderr may contain private application data.
	cmd.Env = []string{}
	for _, key := range []string{"PATH", "HOME", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "HUM_BUILD_MODE", "HUM_CLI", "HUM_LOCAL_RATTLE", "HUM_SANDBOX_RATTLE", "HUM_SANDBOX_BAZEL", "HUM_SANDBOX_VENDOR", "HUM_SANDBOX_SQLITE", "HUM_SANDBOX_RELAY"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	return cmd
}

func startProcess(cmd *exec.Cmd) (*process, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &process{cmd, in, bufio.NewReaderSize(out, 16384)}, nil
}

func (p *process) close() {
	p.in.Close()
	// Let Docker finish on EOF and remove the container; reap a stuck launcher.
	timer := time.AfterFunc(2*time.Second, func() { _ = p.cmd.Cancel() })
	_ = p.cmd.Wait()
	timer.Stop()
}

func readFrame(r *bufio.Reader) ([]byte, error) {
	var frame []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(frame)+len(part) > maxFrame+33 || bytes.ContainsAny(part, "\r\x00") {
			return nil, errWorker
		}
		if err == bufio.ErrBufferFull {
			frame = append(frame, part...)
			continue
		}
		if err != nil || r.Buffered() != 0 {
			return nil, errWorker
		}
		part = part[:len(part)-1]
		if frame != nil {
			part = append(frame, part...)
		}
		if len(part) == 0 || !utf8.Valid(part) {
			return nil, errWorker
		}
		return part, nil
	}
}

// The result is valid until the next exchange on this pipe.
func (p *process) exchange(line []byte) ([]byte, error) {
	if _, err := p.in.Write(line); err != nil {
		return nil, errWorker
	}
	return readFrame(p.out)
}

func (p *process) expectTrue(line string) error {
	result, err := p.exchange([]byte(line + "\n"))
	if err != nil || !bytes.Equal(result, []byte("true")) {
		return errWorker
	}
	return nil
}

type engine struct {
	app, db *process
	cancel  context.CancelFunc
	ctx     context.Context
}

func (e *engine) init() ([][]string, error) {
	timer := time.AfterFunc(30*time.Second, e.cancel)
	defer timer.Stop()
	greeting, err := readFrame(e.app.out)
	migrations, ok := bytes.CutPrefix(greeting, []byte("http\t3\troles\t"))
	if err != nil || !ok || len(migrations) > 65536 || !json.Valid(migrations) {
		return nil, errWorker
	}
	if err := e.db.expectTrue(`["open",` + string(migrations) + `]`); err != nil {
		return nil, err
	}
	frame, err := e.app.exchange([]byte("PREVIEW_ROUTES\n"))
	var routes [][]string
	if err != nil || json.Unmarshal(frame, &routes) != nil || len(routes) == 0 {
		return nil, errWorker
	}
	return routes, nil
}

var allowedMethods = regexp.MustCompile(`^(GET|HEAD|OPTIONS|POST|PATCH|PUT|DELETE)(, ?(GET|HEAD|OPTIONS|POST|PATCH|PUT|DELETE))*$`)
var localTarget = regexp.MustCompile(`^/[!-~]*$`)

func validLocation(s string) bool {
	return len(s) <= 4096 && localTarget.MatchString(s) && !strings.HasPrefix(s, "//") && !strings.Contains(s, "\\")
}

func validTarget(s string) bool {
	return validLocation(s) && !strings.Contains(s, "#")
}

type reply struct {
	Status                                              int
	Kind, Title, Body, Route, Allow, Location, Conflict string
}

func decodeReply(frame []byte) (reply, error) {
	var r reply
	d := json.NewDecoder(bytes.NewReader(frame))
	d.DisallowUnknownFields()
	if d.Decode(&r) != nil || d.InputOffset() != int64(len(frame)) || r.Status < 200 || r.Status > 599 ||
		r.Route != "" && (len(r.Route) > 4096 || r.Route[0] != '/' || strings.ContainsAny(r.Route, "\r\n\t\x00?#")) ||
		r.Allow != "" && (len(r.Allow) > 64 || !allowedMethods.MatchString(r.Allow)) {
		return reply{}, errWorker
	}
	switch r.Kind {
	case "redirect":
		if r.Status != 303 || !validLocation(r.Location) {
			return reply{}, errWorker
		}
	case "json", "text", "html", "empty":
		if r.Location != "" {
			return reply{}, errWorker
		}
	default: // Preview cannot publish, save files, enqueue jobs or open streams.
		return reply{}, errWorker
	}
	return r, nil
}

func sqlOperation(frame []byte) bool {
	if len(frame) > 65536 || bytes.ContainsAny(frame, "\n\r") {
		return false
	}
	// Rattle serializes a compact array. Do not forward session commands, even
	// if a custom entry point writes to the protocol directly.
	return bytes.HasPrefix(frame, []byte(`["query",`)) || bytes.HasPrefix(frame, []byte(`["execute",`)) || bytes.HasPrefix(frame, []byte(`["batch",`))
}

func correlated(frame []byte, id string) ([]byte, error) {
	tag, payload, found := bytes.Cut(frame, []byte{'\t'})
	if !found || string(tag) != id || len(payload) > maxFrame {
		return nil, errWorker
	}
	return payload, nil
}

func (p *process) dispatch(line []byte, id string) ([]byte, error) {
	frame, err := p.exchange(line)
	if err != nil {
		return nil, err
	}
	return correlated(frame, id)
}

// The caller owns the single worker slot for the entire exchange. Any pipe,
// transaction or protocol error permanently retires this preview, never retries.
func (e *engine) request(line []byte, id string, read bool, team int64) (reply, string, error) {
	timer := time.AfterFunc(10*time.Second, e.cancel)
	defer timer.Stop()
	if e.ctx.Err() != nil || e.db.expectTrue(`["begin",`+strconv.FormatBool(read)+`]`) != nil {
		return reply{}, "", errWorker
	}
	frame, err := e.app.dispatch(line, id)
	refused := false
	for calls := 0; err == nil && bytes.HasPrefix(frame, []byte("SQL\t")); calls++ {
		if refused || calls >= 128 || !sqlOperation(frame[4:]) {
			return reply{}, "", errWorker
		}
		answer, errSQL := e.db.exchange(append(frame[4:], '\n'))
		if errSQL != nil || len(answer) > 65536 || !json.Valid(answer) {
			return reply{}, "", errWorker
		}
		// A synchronized refusal poisons only this request. Let the router
		// produce its safe error, then require a confirmed rollback.
		refused = bytes.Equal(answer, []byte("null"))
		frame, err = e.app.dispatch(append(answer, '\n'), id)
	}
	if err != nil {
		return reply{}, "", err
	}
	result, err := decodeReply(frame)
	if err != nil {
		return reply{}, "", err
	}
	if refused {
		if result.Status < 400 {
			result = reply{Status: 500, Kind: "json", Body: `{"error":"Database operation failed"}`}
		}
		return result, "", e.db.expectTrue(`["rollback"]`)
	}
	if !read && team > 0 {
		verdict, err := e.db.exchange([]byte(`["trial",` + strconv.FormatInt(team, 10) + "]\n"))
		switch string(verdict) {
		case `"unchanged"`, `"scoped"`, `"outside"`:
			return result, string(verdict[1 : len(verdict)-1]), err
		default:
			return reply{}, "", errWorker
		}
	}
	if read || result.Status >= 400 {
		return result, "", e.db.expectTrue(`["rollback"]`)
	}
	outcome, err := e.db.exchange([]byte("[\"commit\"]\n"))
	if err == nil && bytes.Equal(outcome, []byte("true")) {
		return result, "", nil
	}
	if err != nil || !bytes.Equal(outcome, []byte("false")) {
		return reply{}, "", errWorker
	}
	// The driver returns false only after confirming rollback of a failed commit.
	if result.Conflict != "" {
		return reply{Status: 409, Kind: "html", Route: result.Route, Title: "Transaction conflict", Body: result.Conflict}, "", nil
	}
	return reply{Status: 409, Kind: "json", Route: result.Route, Body: `{"error":"Transaction conflict. Reload and try again."}`}, "", nil
}
