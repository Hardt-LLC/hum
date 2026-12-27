package sqlite

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

// Drive the same bounded, line-oriented interface as the parent process.
func previewScript(t *testing.T, commands ...[2]string) {
	t.Helper()
	var input, want strings.Builder
	for _, cmd := range commands {
		input.WriteString(cmd[0] + "\n")
		want.WriteString(cmd[1] + "\n")
	}
	var got bytes.Buffer
	if err := Preview(strings.NewReader(input.String()), &got); err != nil {
		t.Fatal(err)
	}
	if got.String() != want.String() {
		t.Fatalf("replies:\n%s\nwant:\n%s", got.String(), want.String())
	}
}

const openWorkspace = `["open",[{"id":"ws","sql":"CREATE TABLE triage_workspaces(id INTEGER PRIMARY KEY, title TEXT)"},{"id":"items","sql":"CREATE TABLE items(team_id, hidden INTEGER, body TEXT)"},{"id":"unscoped","sql":"CREATE TABLE globals(val TEXT)"},{"id":"w","sql":"INSERT INTO triage_workspaces VALUES(1,'one'),(2,'two')"},{"id":"i","sql":"INSERT INTO items VALUES(1,0,'mine'),(2,1,'hidden')"}]]`

func TestPreviewWriteScope(t *testing.T) {
	for _, tc := range []struct{ name, sql, verdict string }{
		{"workspace title", "UPDATE triage_workspaces SET title='new' WHERE id=1", `"scoped"`},
		{"hidden peer delete", "DELETE FROM items WHERE hidden=1", `"outside"`},
		{"move into team", "UPDATE items SET team_id=1 WHERE team_id=2", `"outside"`},
		{"move out of team", "UPDATE items SET team_id=2 WHERE team_id=1", `"outside"`},
		{"unscoped insert", "INSERT INTO globals VALUES('new')", `"outside"`},
		{"null team", "INSERT INTO items(team_id) VALUES(NULL)", `"outside"`},
		{"text team not integer", "INSERT INTO items(team_id) VALUES('1')", `"outside"`},
		{"own delete", "DELETE FROM items WHERE team_id=1", `"scoped"`},
		{"same row contents", "UPDATE items SET body=body WHERE team_id=2", `"unchanged"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			previewScript(t,
				[2]string{openWorkspace, `true`}, [2]string{`["begin",false]`, `true`},
				[2]string{`["execute","` + tc.sql + `",[]]`, `1`}, [2]string{`["trial",1]`, tc.verdict},
				[2]string{`["begin",true]`, `true`},
				[2]string{`["query","SELECT team_id,body FROM items ORDER BY team_id",[]]`, `[{"team_id":1,"body":"mine"},{"team_id":2,"body":"hidden"}]`},
				[2]string{`["query","SELECT title FROM triage_workspaces WHERE id=1",[]]`, `[{"title":"one"}]`},
				[2]string{`["query","SELECT val FROM globals",[]]`, `[]`}, [2]string{`["commit"]`, `true`},
			)
		})
	}
}

func TestPreviewTrialRejectsDeferredForeignKey(t *testing.T) {
	previewScript(t,
		[2]string{`["open",[{"id":"teams","sql":"CREATE TABLE teams(id INTEGER PRIMARY KEY)"},{"id":"notes","sql":"CREATE TABLE notes(team_id INTEGER REFERENCES teams(id) DEFERRABLE INITIALLY DEFERRED)"}]]`, `true`},
		[2]string{`["begin",false]`, `true`}, [2]string{`["execute","INSERT INTO notes VALUES(1)",[]]`, `1`},
		[2]string{`["trial",1]`, `null`},
		[2]string{`["begin",false]`, `true`}, [2]string{`["execute","INSERT INTO notes VALUES(1)",[]]`, `1`},
		[2]string{`["commit"]`, `false`},
		[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT COUNT(*) AS n FROM notes",[]]`, `[{"n":0}]`})
}

func TestPreviewTrialRefusalRollsBack(t *testing.T) {
	for _, trial := range []string{`["trial"]`, `["trial",0]`, `["trial",-1]`, `["trial",1.5]`, `["trial","1"]`, `["trial",9007199254740992]`, `["trial",1,2]`} {
		previewScript(t, [2]string{openWorkspace, `true`}, [2]string{`["begin",false]`, `true`},
			[2]string{`["execute","DELETE FROM items",[]]`, `2`}, [2]string{trial, `null`},
			[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT count(*) AS n FROM items",[]]`, `[{"n":2}]`})
	}
}

func TestPreviewPoisonedTrial(t *testing.T) {
	previewScript(t, [2]string{openWorkspace, `true`}, [2]string{`["begin",false]`, `true`},
		[2]string{`["batch",[["DELETE FROM items WHERE team_id=1",[]],["UPDATE missing SET x=1",[]]]]`, `null`},
		[2]string{`["query","SELECT 1",[]]`, `null`}, [2]string{`["trial",1]`, `null`},
		[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT count(*) AS n FROM items",[]]`, `[{"n":2}]`})
}

func TestPreviewRefusesDurableCommands(t *testing.T) {
	previewScript(t, [2]string{`["status",[]]`, `null`}, [2]string{`["migrate",[]]`, `null`},
		[2]string{`["open","/tmp/foreign.sqlite"]`, `null`},
		[2]string{`["open",[{"id":"bad","sql":"ATTACH DATABASE 'file' AS other"}]]`, `null`},
		[2]string{openWorkspace, `true`}, [2]string{`["begin",true]`, `true`},
		[2]string{`["query","SELECT * FROM hum_migrations",[]]`, `null`}, [2]string{`["rollback"]`, `true`})
}

func TestPreviewDeniedSQLPoisonsWrite(t *testing.T) {
	for _, bad := range []string{
		`["query","SELECT * FROM pragma_table_info('items')",[]]`,
		`["query","SELECT * FROM sqlite_schema",[]]`,
		`["query","SELECT load_extension('unused')",[]]`,
		`["execute","DELETE FROM 'HuM_MiGrAtIoNs'",[]]`,
		`["query","SELECT 9223372036854775807",[]]`,
	} {
		previewScript(t, [2]string{openWorkspace, `true`}, [2]string{`["begin",false]`, `true`},
			[2]string{`["execute","DELETE FROM items",[]]`, `2`}, [2]string{bad, `null`},
			[2]string{`["commit"]`, `null`}, [2]string{`["begin",true]`, `true`},
			[2]string{`["query","SELECT count(*) AS n FROM items",[]]`, `[{"n":2}]`})
	}
}

func TestPreviewMigrationsAreAtomic(t *testing.T) {
	const create = `{"id":"create","sql":"CREATE TABLE notes(id INTEGER PRIMARY KEY) STRICT"}`
	const seed = `{"id":"seed","sql":"INSERT INTO notes VALUES(1)"}`
	const alter = `{"id":"alter","sql":"ALTER TABLE notes ADD COLUMN score BIGINT NOT NULL DEFAULT 0 CHECK(score >= 0)"}`
	previewScript(t,
		[2]string{`["open",[` + create + `,` + seed + `,{"id":"bad","sql":"DROP TABLE hum_migrations"}]]`, `null`},
		[2]string{`["open",[` + create + `,` + seed + `,` + alter + `]]`, `true`},
		[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT id,score FROM notes",[]]`, `[{"id":1,"score":0}]`})
}

func TestPreviewAggregate(t *testing.T) {
	previewScript(t, [2]string{`["open",[]]`, `true`}, [2]string{`["begin",true]`, `true`},
		[2]string{`["query","SELECT hum_sum(n) AS s FROM (SELECT 9223372036854775807 AS n UNION ALL SELECT 9223372036854775807 UNION ALL SELECT 3 UNION ALL SELECT -9223372036854775807 UNION ALL SELECT -9223372036854775807)",[]]`, `[{"s":3}]`},
		[2]string{`["query","SELECT hum_sum(1.5) AS s, hum_sum(NULL) AS t, hum_sum(9007199254740992) AS u",[]]`, `[{"s":null,"t":null,"u":null}]`})
}

func TestPreviewSnapshotLimits(t *testing.T) {
	previewScript(t, [2]string{`["open",[{"id":"n","sql":"CREATE TABLE n(team_id)"},{"id":"seed","sql":"INSERT INTO n VALUES(1)"}]]`, `true`},
		[2]string{`["begin",false]`, `true`},
		[2]string{`["batch",[["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]]]]`, `[1,2,4,8,16,32,64,128]`},
		[2]string{`["execute","INSERT INTO n VALUES(1)",[]]`, `1`}, [2]string{`["trial",1]`, `null`},
		[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT count(*) AS n FROM n",[]]`, `[{"n":1}]`})
}

// An expired request must roll back earlier successful writes, and a fresh
// transaction must receive a fresh deadline (including on the portable driver).
func TestPreviewExpiredRequestRollsBack(t *testing.T) {
	flag := makeFlag()
	defer flag.free()
	s := session{cancel: flag, timeout: operationTimeout}
	defer func() { s.db.close() }()
	check := func(line, want string) {
		t.Helper()
		if got := string(s.handle([]byte(line))); got != want || s.fatal {
			t.Fatalf("%s: got %s, fatal %t; want %s", line, got, s.fatal, want)
		}
	}
	check(openWorkspace, "true")
	check(`["begin",false]`, "true")
	check(`["execute","DELETE FROM items",[]]`, "2")
	// Each workspace has two rows. A full count would visit 2^26 tuples;
	// the SQLite VM progress callback must abort a step that is already running.
	product := `["query","SELECT count(*) AS n FROM ` + strings.Repeat("triage_workspaces,", 25) + `triage_workspaces WHERE ?=1",[`
	check(product+`0]]`, `[{"n":0}]`)
	s.timeout = 20 * time.Millisecond
	check(product+`1]]`, "null")
	s.timeout = operationTimeout
	check(`["commit"]`, "null")
	check(`["begin",true]`, "true")
	check(`["query","SELECT count(*) AS n FROM items",[]]`, `[{"n":2}]`)
}

func TestPreviewBoundedFrames(t *testing.T) {
	var got bytes.Buffer
	input := strings.Repeat(" ", 3*maxBytes) + "\n[\"open\",[]]\n[\"begin\",true]"
	if err := Preview(strings.NewReader(input), &got); err != nil || got.String() != "null\ntrue\n" {
		t.Fatalf("replies %q, err %v", got.String(), err)
	}
}
