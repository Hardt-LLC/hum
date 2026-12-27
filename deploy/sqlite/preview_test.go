package sqlite

import (
	"bytes"
	"strings"
	"testing"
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
	c := connect(t, t.TempDir())
	c.check(openWorkspace, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(`["trial",1]`, `null`)
	c.check(`["commit"]`, `null`)
}

func TestPreviewSnapshotLimits(t *testing.T) {
	previewScript(t, [2]string{`["open",[{"id":"n","sql":"CREATE TABLE n(team_id)"},{"id":"seed","sql":"INSERT INTO n VALUES(1)"}]]`, `true`},
		[2]string{`["begin",false]`, `true`},
		[2]string{`["batch",[["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]],["INSERT INTO n SELECT * FROM n",[]]]]`, `[1,2,4,8,16,32,64,128]`},
		[2]string{`["execute","INSERT INTO n VALUES(1)",[]]`, `1`}, [2]string{`["trial",1]`, `null`},
		[2]string{`["begin",true]`, `true`}, [2]string{`["query","SELECT count(*) AS n FROM n",[]]`, `[{"n":1}]`})
}

func TestPreviewBoundedFrames(t *testing.T) {
	var got bytes.Buffer
	input := strings.Repeat(" ", 3*maxBytes) + "\n[\"open\",[]]\n[\"begin\",true]"
	if err := Preview(strings.NewReader(input), &got); err != nil || got.String() != "null\ntrue\n" {
		t.Fatalf("replies %q, err %v", got.String(), err)
	}
}
