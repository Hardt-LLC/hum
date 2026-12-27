//go:build cgo

package sqlite

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Exercise the actual wire protocol, including rollback on a dropped socket.
type client struct {
	t    *testing.T
	c    net.Conn
	r    *bufio.Reader
	done chan struct{}
}

func connect(t *testing.T, dir string) *client {
	t.Helper()
	return connectWithTimeout(t, dir, operationTimeout)
}

func connectWithTimeout(t *testing.T, dir string, timeout time.Duration) *client {
	t.Helper()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	a, b := net.Pipe()
	c := &client{t, a, bufio.NewReader(a), make(chan struct{})}
	go func() { serve(context.Background(), b, dir, timeout); close(c.done) }()
	t.Cleanup(c.close)
	return c
}
func (c *client) close() { c.c.Close(); <-c.done }
func (c *client) check(line, want string) {
	c.t.Helper()
	c.c.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := fmt.Fprintln(c.c, line); err != nil {
		c.t.Fatal(err)
	}
	answer, err := c.r.ReadString('\n')
	if err != nil {
		c.t.Fatal(err)
	}
	var got, expected any
	if json.Unmarshal([]byte(answer), &got) != nil || json.Unmarshal([]byte(want), &expected) != nil || !reflect.DeepEqual(got, expected) {
		c.t.Fatalf("%s: got %s, want %s", line, answer, want)
	}
}

const notes = `{"id":"notes","sql":"CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT UNIQUE) STRICT"}`
const seed = `{"id":"seed","sql":"INSERT INTO notes(body) VALUES ('seed')"}`
const duplicate = `{"id":"fail","sql":"INSERT INTO notes(body) VALUES ('seed')"}`
const openNotes = `["open",[` + notes + `]]`
const insert = `["execute","INSERT INTO notes(body) VALUES (?)",["saved"]]`
const queryNotes = `["query","SELECT body FROM notes ORDER BY id",[]]`

func TestMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "app.sqlite")
	c := connect(t, dir)
	c.check(`["status",[`+notes+`]]`, `0`)
	c.check(`["migrate",[`+notes+`,`+seed+`,`+duplicate+`]]`, `null`)
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("published incomplete database")
	}
	c.check(`["migrate",[`+notes+`]]`, `1`)
	c.check(`["status",[`+notes+`,`+seed+`]]`, `1`)
	c.check(`["status",[]]`, `null`)
	c.check(`["status",[`+strings.Replace(notes, "STRICT", "STRICT ", 1)+`]]`, `null`)
	c.check(`["migrate",[`+notes+`,`+seed+`,`+duplicate+`]]`, `null`)
	c.check(`["status",[`+notes+`,`+seed+`]]`, `1`)
	c.check(`["migrate",[`+notes+`,`+seed+`,{"id":"extra","sql":"ALTER TABLE notes ADD COLUMN n BIGINT"}]]`, `3`)
	c.check(`["status",[`+notes+`,`+seed+`,{"id":"extra","sql":"ALTER TABLE notes ADD COLUMN n BIGINT"}]]`, `3`)
}

func TestRollback(t *testing.T) {
	dir := t.TempDir()
	c := connect(t, dir)
	c.check(openNotes, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(`["batch",[["INSERT INTO notes(body) VALUES (?)",["first"]],["DELETE FROM notes WHERE id=?",[7]]]]`, `[1,0]`)
	c.check(insert, `1`)
	c.check(insert, `null`)
	c.check(queryNotes, `null`)
	c.check(`["commit"]`, `null`)
	c.check(`["begin",false]`, `true`)
	c.check(insert, `1`)
	c.close()
	c = connect(t, dir)
	c.check(openNotes, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(queryNotes, `[]`)
	c.check(insert, `null`)
	c.check(`["rollback"]`, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(insert, `1`)
	c.check(`["commit"]`, `true`)
	c.close()
	c = connect(t, dir)
	c.check(openNotes, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(queryNotes, `[{"body":"saved"}]`)
}

func TestDurableRefusesTrial(t *testing.T) {
	c := connect(t, t.TempDir())
	c.check(openWorkspace, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(`["trial",1]`, `null`)
	c.check(`["commit"]`, `null`)
}

func TestTypedResultsAndLimits(t *testing.T) {
	c := connect(t, t.TempDir())
	c.check(openNotes, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(`["query","SELECT typeof(?) AS kind, ? AS n, ? AS z, char(0)||? AS t",[1,-9007199254740991,null,"🐝<&"]]`, `[{"kind":"integer","n":-9007199254740991,"z":null,"t":"\u0000🐝<&"}]`)
	c.check(`["query","SELECT hum_sum(n) AS total FROM (SELECT 9223372036854775807 AS n UNION ALL SELECT 1 UNION ALL SELECT -9223372036854775807)",[]]`, `[{"total":1}]`)
	c.check(`["commit"]`, `true`)
	for _, bad := range []string{
		`["query","SELECT 1.5",[]]`, `["query","SELECT x'01'",[]]`, `["query","SELECT 9007199254740992",[]]`,
		`["query","SELECT ?",[1e0]]`, `["query","SELECT ?",[1.0]]`, `["query","SELECT ?",[true]]`, `["query","SELECT ?",["\udc00"]]`, `["query","SELECT ?",["x\u0000y"]]`,
		`["query","SELECT 1 AS n, 2 AS n WHERE 0",[]]`, `["query","SELECT printf('%065536d',0) AS n",[]]`, `["query","SELECT a.key FROM json_each(?) a",["[` + strings.Repeat("0,", 256) + `0]"]]`,
		`["execute","DELETE FROM 'HuM_MiGrAtIoNs'",[]]`, `["query","SELECT * FROM main.sqlite_schema",[]]`, `["query","SELECT (WITH t AS (SELECT 1) SELECT * FROM t)",[]]`,
		`["execute","COMMIT",[]]`, `["execute","DELETE FROM notes; BEGIN",[]]`, `["query","SELECT ?1",[9]]`, `["begin",false]`,
	} {
		c.check(`["begin",false]`, `true`)
		c.check(insert, `1`)
		c.check(bad, `null`)
		c.check(`["commit"]`, `null`)
	}
	c.check(`["begin",false]`, `true`)
	for range 8 {
		c.check(`["batch",[`+strings.Repeat(`["DELETE FROM notes",[]],`, 15)+`["DELETE FROM notes",[]]]]`, `[`+strings.Repeat(`0,`, 15)+`0]`)
	}
	c.check(insert, `null`)
	c.check(`["commit"]`, `null`)
}

func TestHostedDatabase(t *testing.T) {
	dir := t.TempDir()
	c := connect(t, dir)
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(realDir, "app.sqlite")
	if err = os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	flag := makeFlag()
	defer flag.free()
	raw, err := openDriver(path, false, flag)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.close()
	// Construct the on-disk layout independently, using the existing hosted
	// driver's literal SQL and a deliberately different SQLite connection.
	const sql = `CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT UNIQUE) STRICT`
	err = raw.exec(`CREATE TABLE hum_migrations (step INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sql TEXT NOT NULL) STRICT;` + sql + `; INSERT INTO notes(body) VALUES ('hosted'); INSERT INTO hum_migrations VALUES (1,'notes','` + sql + `')`)
	if err != nil {
		t.Fatal(err)
	}
	raw.close()
	c.check(openNotes, `null`)
	c.check(`["status",[`+notes+`]]`, `null`)
	raw, err = openDriver(path, false, flag)
	if err != nil {
		t.Fatal(err)
	}
	if err = raw.exec(`PRAGMA application_id=0x48756d33`); err != nil {
		t.Fatal(err)
	}
	raw.close()
	c.check(`["status",[`+notes+`]]`, `1`)
	c.check(openNotes, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(queryNotes, `[{"body":"hosted"}]`)
	c.close()
	raw, err = openDriver(path, false, flag)
	if err != nil {
		t.Fatal(err)
	}
	if err = raw.exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}
	raw.close()
	c = connect(t, dir)
	c.check(`["status",[`+notes+`]]`, `null`)
	c.check(openNotes, `null`)
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, err = os.Lstat(path + suffix); !os.IsNotExist(err) {
			t.Fatal("created sidecar " + suffix)
		}
	}
}

func TestDeferredCommit(t *testing.T) {
	dir := t.TempDir()
	c := connect(t, dir)
	const schema = `["open",[` + notes + `,{"id":"links","sql":"CREATE TABLE links(n INTEGER REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED)"}]]`
	c.check(schema, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(insert, `1`)
	c.check(`["execute","INSERT INTO links VALUES (?)",[99]]`, `1`)
	c.check(`["commit"]`, `false`)
	c.check(`["begin",false]`, `true`)
	c.check(queryNotes, `[]`)
	c.check(`["query","SELECT n FROM links",[]]`, `[]`)
	c.check(insert, `1`)
	c.check(`["execute","INSERT INTO links VALUES (?)",[1]]`, `1`)
	c.check(`["commit"]`, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(`["query","SELECT n FROM links",[]]`, `[{"n":1}]`)
}

func TestStatementDeadline(t *testing.T) {
	c := connectWithTimeout(t, t.TempDir(), 20*time.Millisecond)
	c.check(`["open",[`+notes+`,{"id":"seed","sql":"INSERT INTO notes(id) VALUES (1),(2),(3),(4),(5),(6),(7),(8)"}]]`, `true`)
	const product = ` FROM notes a,notes b,notes c,notes d,notes e,notes f,notes g,notes h WHERE a.id <= ?`
	for _, op := range []struct{ prefix, fast string }{
		{`["query","SELECT count(*) AS n`, `[{"n":0}]`},
		{`["execute","INSERT INTO notes(id) SELECT 100+count(*)`, `1`},
	} {
		c.check(`["begin",false]`, `true`)
		c.check(op.prefix+product+`",[0]]`, op.fast)
		c.check(insert, `1`)
		c.check(op.prefix+product+`",[8]]`, `null`)
		c.check(`["rollback"]`, `true`)
		c.check(`["begin",true]`, `true`)
		c.check(`["query","SELECT count(*) AS n FROM notes",[]]`, `[{"n":8}]`)
		c.check(`["commit"]`, `true`)
	}
}

func socketTestDir(t *testing.T) string {
	t.Helper()
	// Keep paths short enough for Darwin's 104-byte sockaddr_un and resolve
	// /tmp itself: native private-directory checks reject symbolic links.
	dir, err := os.MkdirTemp("/tmp", "hum-sock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	physical, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return physical
}

func TestSupervisor(t *testing.T) {
	dir := socketTestDir(t)
	sock := filepath.Join(dir, "s")
	state := filepath.Join(dir, "no-state")
	for _, tc := range []struct {
		script string
		code   int
	}{
		{`[ -S "$1" ] && [ "$2" = 'argument with spaces' ] || exit 4; exit 23`, 23},
		{`kill -TERM $$`, 143},
	} {
		code, err := run([]string{"/bin/sh", "-c", tc.script, "child", sock, "argument with spaces"}, sock, state)
		if code != tc.code || err != nil {
			t.Fatalf("child exit %d %v, want %d", code, err, tc.code)
		}
	}
	for _, p := range []string{state, sock} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("unexpected file %s", p)
		}
	}
}

// A replacement entry belongs to whoever published it, not the old listener.
func TestSupervisorSocketReplacement(t *testing.T) {
	dir := socketTestDir(t)
	socket := filepath.Join(dir, "s")
	code, err := run([]string{"/bin/sh", "-c", `mv "$1" "$1.old" && printf replacement > "$1"`, "child", socket}, socket, dir)
	if err != nil || code != 0 {
		t.Fatalf("child exit %d: %v", code, err)
	}
	if b, err := os.ReadFile(socket); err != nil || string(b) != "replacement" {
		t.Fatalf("replacement lost: %q, %v", b, err)
	}
}

func TestListen(t *testing.T) {
	root := socketTestDir(t)
	dir := filepath.Join(root, "state")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(root, "s")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	var listenErr error
	go func() { defer close(done); listenErr = Listen(ctx, dir, socket) }()
	stop := func() {
		cancel()
		select {
		case <-done:
			if listenErr != nil {
				t.Fatal(listenErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("driver failed to stop")
		}
	}
	t.Cleanup(stop)
	dial := func() *client {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			conn, err := net.Dial("unix", socket)
			if err == nil {
				t.Cleanup(func() { conn.Close() })
				return &client{t: t, c: conn, r: bufio.NewReader(conn)}
			}
			select {
			case <-done:
				t.Fatalf("driver exited: %v", listenErr)
			default:
			}
			if time.Now().After(deadline) {
				t.Fatal(err)
			}
			time.Sleep(time.Millisecond)
		}
	}
	first := dial()
	first.check(`[]`, `null`)
	first.check(`["status",[]]`, `0`)
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("unexpected initial state: %v, %v", entries, err)
	}
	if info, err := os.Lstat(socket); err != nil || info.Mode() != os.ModeSocket|0600 {
		t.Fatalf("nonprivate socket: %v, %v", info, err)
	}
	if lock, err := lockDirectory(dir, syscall.LOCK_EX); err == nil {
		lock.Close()
		t.Fatal("snapshot lock was not held")
	}
	contender, stopContender := context.WithTimeout(ctx, 2*time.Second)
	defer stopContender()
	if err := Listen(contender, dir, socket); err == nil {
		t.Fatal("replaced live listener")
	}
	first.check(openNotes, `true`)
	first.check(`["begin",false]`, `true`)
	first.check(insert, `1`)
	second := dial()
	first.c.Close()
	second.check(`["commit"]`, `null`)
	second.check(openNotes, `true`)
	second.check(`["begin",false]`, `true`)
	second.check(queryNotes, `[]`)
	second.check(insert, `1`)
	stop() // cancellation must close a connected client and roll back its write
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Fatalf("socket not removed: %v", err)
	}
	lock, err := lockDirectory(dir, syscall.LOCK_EX)
	if err != nil {
		t.Fatal(err)
	}
	lock.Close()
	check := connect(t, dir)
	check.check(openNotes, `true`)
	check.check(`["begin",true]`, `true`)
	check.check(queryNotes, `[]`)
}

func TestListenUnsafePaths(t *testing.T) {
	root := socketTestDir(t)
	unsafeParent := filepath.Join(root, "unsafe")
	leaf := filepath.Join(unsafeParent, "leaf")
	if err := os.MkdirAll(leaf, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(unsafeParent, 0777); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for _, paths := range [][2]string{
		{leaf, root + "/s"}, {root, leaf + "/s"}, {root, alias + "/s"}, {root, root + "/./s"},
		{root, "relative"}, {alias, root + "/s"}, {root, root + "/app.sqlite"},
		{root, root + "/s\r"}, {root, root + "/s\n"},
	} {
		if err := Listen(ctx, paths[0], paths[1]); err == nil {
			t.Fatalf("accepted unsafe configuration: %q", paths)
		}
	}
}

func TestLocalDriver(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	app := filepath.Join(dir, "app")
	if err := os.WriteFile(app, []byte("#!/bin/sh\n[ \"$3\" = --sqlite-socket ] && [ -S \"$4\" ] || exit 8\nexit 23\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if code, err := Local(dir, []string{app, "--hum-migrate", "status"}); err != nil || code != 23 {
		t.Fatalf("local launch: %d %v", code, err)
	}
	if err := os.Symlink(dir, dir+".alias"); err != nil {
		t.Fatal(err)
	}
	for _, root := range []string{dir + ".alias", "relative", dir + "/../" + filepath.Base(dir)} {
		if _, err := Local(root, []string{app, "--hum-migrate", "apply"}); err == nil {
			t.Fatal("accepted aliased state")
		}
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := Local(dir, []string{app, "--hum-migrate", "status"}); err == nil {
		t.Fatal("accepted nonprivate state")
	}
}
func TestRejectUnownedStorage(t *testing.T) {
	dir := t.TempDir()
	other := filepath.Join(t.TempDir(), "valuable")
	path := filepath.Join(dir, "app.sqlite")
	if err := os.WriteFile(other, []byte(strings.Repeat("unrelated", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	c := connect(t, dir)
	for _, link := range []func(string, string) error{os.Symlink, os.Link} {
		if err := link(other, path); err != nil {
			t.Fatal(err)
		}
		c.check(openNotes, `null`)
		os.Remove(path)
	}
	if err := os.Symlink(other, path+"-journal"); err != nil {
		t.Fatal(err)
	}
	c.check(openNotes, `null`)
	os.Remove(path + "-journal")
	b, err := os.ReadFile(other)
	if err != nil || string(b) != strings.Repeat("unrelated", 32) {
		t.Fatal("changed foreign file")
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	c.check(openNotes, `null`)
}
