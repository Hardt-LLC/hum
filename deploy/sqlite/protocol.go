package sqlite

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
var yes, no, conflict = []byte("true"), []byte("null"), []byte("false")

const operationTimeout = 5 * time.Second
const migrationTimeout = 5 * time.Minute

// encoding/json replaces invalid UTF-8 and lone surrogate escapes with U+FFFD.
// The wire is lossless: validate those cases before decoding anything.
func wellFormed(b []byte) bool {
	if !utf8.Valid(b) || bytes.IndexByte(b, '\r') >= 0 {
		return false
	}
	for i := 0; i < len(b); i++ {
		if b[i] != '\\' {
			continue
		}
		i++
		if i >= len(b) {
			return false
		}
		if b[i] != 'u' {
			continue
		}
		if i+5 > len(b) {
			return false
		}
		n, err := strconv.ParseUint(string(b[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		if n < 0xd800 || n > 0xdfff {
			continue
		}
		if n > 0xdbff || i+7 > len(b) || b[i+1] != '\\' || b[i+2] != 'u' {
			return false
		}
		n, err = strconv.ParseUint(string(b[i+3:i+7]), 16, 16)
		if err != nil || n < 0xdc00 || n > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}
func array(raw []byte) ([]json.RawMessage, error) {
	var a []json.RawMessage
	if json.Unmarshal(raw, &a) != nil || a == nil {
		return nil, invalid
	}
	return a, nil
}
func text(raw []byte) (string, error) {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", invalid
	}
	return s, nil
}
func manifest(raw []byte) ([]migration, error) {
	a, err := array(raw)
	if err != nil || len(a) > 128 {
		return nil, invalid
	}
	steps := make([]migration, 0, len(a))
	seen := make(map[string]bool, len(a))
	size := 2
	for _, v := range a {
		d := json.NewDecoder(bytes.NewReader(v))
		tok, err := d.Token()
		if err != nil || tok != json.Delim('{') {
			return nil, invalid
		}
		var s migration
		var id, sql bool
		for d.More() {
			key, err := d.Token()
			if err != nil {
				return nil, invalid
			}
			val, err := d.Token()
			str, ok := val.(string)
			if err != nil || !ok {
				return nil, invalid
			}
			switch key {
			case "id":
				if id {
					return nil, invalid
				}
				s.id = str
				id = true
			case "sql":
				if sql {
					return nil, invalid
				}
				s.sql = str
				sql = true
			default:
				return nil, invalid
			}
		}
		if !id || !sql || !idPattern.MatchString(s.id) || seen[s.id] || len(s.sql) > 8192 {
			return nil, invalid
		}
		if len(steps) > 0 {
			size++
		}
		size += len(`{"id":,"sql":}`) + len(appendText(nil, s.id)) + len(appendText(nil, s.sql))
		if size > maxBytes {
			return nil, invalid
		}
		seen[s.id] = true
		steps = append(steps, s)
	}
	return steps, nil
}
func bindings(raw []byte) ([]any, error) {
	a, err := array(raw)
	if err != nil || len(a) > 64 {
		return nil, invalid
	}
	args := make([]any, len(a))
	for i, v := range a {
		switch v[0] {
		case 'n':
			if string(v) != "null" {
				return nil, invalid
			}
		case '"':
			s, err := text(v)
			if err != nil || strings.IndexByte(s, 0) >= 0 {
				return nil, invalid
			}
			args[i] = s
		default:
			n, err := strconv.ParseInt(string(v), 10, 64)
			if err != nil || n < -maxInt || n > maxInt {
				return nil, invalid
			}
			args[i] = n
		}
	}
	return args, nil
}

type session struct {
	dir                      string
	cancel                   cancelFlag
	db                       *database
	timeout                  time.Duration
	active, readOnly, failed bool
	fatal, preview           bool
	calls                    int
}

func (s *session) run(mode string, pair []json.RawMessage) ([]byte, error) {
	if len(pair) != 2 {
		return nil, invalid
	}
	sql, err := text(pair[0])
	if err != nil {
		return nil, err
	}
	args, err := bindings(pair[1])
	if err != nil {
		return nil, err
	}
	return s.db.operation(mode, sql, args)
}
func (s *session) handle(line []byte) []byte {
	answer, err := s.request(line)
	if err == nil {
		return answer
	}
	if s.active && !s.failed {
		// Release the write lock immediately. Remember the poison until the
		// caller finishes, so it can neither save nor continue this unit.
		s.failed = true
		// An interrupted write may already have rolled the transaction back.
		if !s.db.idle() && !s.db.rollbackActive() {
			s.fatal = true
		}
	}
	return no
}
func (s *session) request(line []byte) ([]byte, error) {
	if !wellFormed(line) {
		return nil, invalid
	}
	a, err := array(line)
	if err != nil || len(a) == 0 {
		return nil, invalid
	}
	mode, err := text(a[0])
	if err != nil {
		return nil, err
	}
	budget := s.timeout
	if mode == "open" || mode == "status" || mode == "migrate" {
		budget = migrationTimeout
	}
	s.cancel.start(budget)
	switch mode {
	case "open", "status", "migrate":
		if s.active || s.db != nil || len(a) != 2 || (s.preview && mode != "open") {
			return nil, invalid
		}
		steps, err := manifest(a[1])
		if err != nil {
			return nil, err
		}
		if s.preview {
			s.db, err = openPreview(steps, s.cancel)
			return yes, err
		}
		db, count, err := storage(s.dir, mode, steps, s.cancel)
		if err != nil {
			return nil, err
		}
		s.db = db
		if mode == "open" {
			return yes, nil
		}
		return strconv.AppendInt(nil, int64(count), 10), nil
	case "begin":
		if s.db == nil || s.active || len(a) != 2 {
			return nil, invalid
		}
		var read bool
		switch string(a[1]) {
		case "true":
			read = true
		case "false":
		default:
			return nil, invalid
		}
		cmd := "PRAGMA query_only=OFF; BEGIN IMMEDIATE"
		if read {
			cmd = "PRAGMA query_only=ON; BEGIN"
		}
		if err = s.db.exec(cmd); err != nil {
			return nil, err
		}
		s.active = true
		s.readOnly = read
		s.failed = false
		s.calls = 0
		return yes, nil
	case "trial":
		if !s.preview || !s.active {
			return nil, invalid
		}
		return s.trial(a[1:])
	case "commit", "rollback":
		if !s.active || len(a) != 1 {
			return nil, invalid
		}
		s.active = false
		if s.failed {
			if mode == "commit" {
				return nil, invalid
			}
			return yes, nil
		}
		if err = s.db.exec(strings.ToUpper(mode)); err != nil {
			if mode == "commit" && err == foreignKeyConstraint && s.db.rollbackActive() {
				return conflict, nil
			}
			s.fatal = true
			return nil, err
		}
		return yes, nil
	case "query", "execute", "batch":
		if !s.active || s.failed || len(line) > maxBytes || s.readOnly && mode != "query" {
			return nil, invalid
		}
		if mode != "batch" {
			s.calls++
			if s.calls > maxCalls {
				return nil, invalid
			}
			return s.run(mode, a[1:])
		}
		if len(a) != 2 {
			return nil, invalid
		}
		writes, err := array(a[1])
		if err != nil || len(writes) == 0 || len(writes) > 16 {
			return nil, invalid
		}
		s.calls += len(writes)
		if s.calls > maxCalls {
			return nil, invalid
		}
		out := []byte{'['}
		for i, raw := range writes {
			pair, err := array(raw)
			if err != nil {
				return nil, err
			}
			count, err := s.run("execute", pair)
			if err != nil {
				return nil, err
			}
			if i > 0 {
				out = append(out, ',')
			}
			out = append(out, count...)
		}
		return append(out, ']'), nil
	default:
		return nil, invalid
	}
}

const maxFrame = 2*maxBytes + 64

// The returned frame borrows the reader buffer until the next read. A nil
// frame with no error is an oversized request, fully drained to the next LF.
func readFrame(r *bufio.Reader) ([]byte, error) {
	line, err := r.ReadSlice('\n')
	if err == bufio.ErrBufferFull {
		for err == bufio.ErrBufferFull {
			_, err = r.ReadSlice('\n')
		}
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	return line[:len(line)-1], nil
}

// Keep reading one request ahead so EOF can interrupt an expensive sqlite3_step
// via its progress handler. A partial frame at EOF is never dispatched. Drain
// an oversized frame without allocating it and return a single null for it.
func frames(conn net.Conn, requests chan<- []byte, done <-chan struct{}, cancel cancelFlag) {
	defer close(requests)
	defer cancel.stop()
	r := bufio.NewReaderSize(conn, maxFrame+1)
	for {
		line, err := readFrame(r)
		if err != nil {
			return
		}
		select {
		case requests <- bytes.Clone(line):
		case <-done:
			return
		}
	}
}
func serve(ctx context.Context, conn net.Conn, dir string, timeout time.Duration) {
	defer conn.Close()
	cancel := makeFlag()
	if cancel.p == nil {
		return
	}
	defer cancel.free()
	// Child exit must interrupt SQLite even if the reader is holding a pipelined
	// frame and cannot observe socket EOF until the previous call completes.
	stopped := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { cancel.stop(); conn.Close(); close(stopped) })
	defer func() {
		if !stop() {
			<-stopped
		}
	}()
	s := session{dir: dir, cancel: cancel, timeout: timeout}
	defer func() { s.db.close() }()
	requests := make(chan []byte)
	done := make(chan struct{})
	readerDone := make(chan struct{})
	go func() { defer close(readerDone); frames(conn, requests, done, cancel) }()
	defer func() { close(done); conn.Close(); <-readerDone }()
	for line := range requests {
		if ctx.Err() != nil {
			return
		}
		answer := s.handle(line)
		b := net.Buffers{answer, []byte{'\n'}}
		if _, err := b.WriteTo(conn); err != nil || s.fatal {
			return
		}
	}
}
