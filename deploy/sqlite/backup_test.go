//go:build cgo

package sqlite

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func recoveryDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

const oldHistory = `[` + notes + `]`
const nextHistory = `[` + notes + `,` + seed + `]`

func storedNotes(t *testing.T) string {
	t.Helper()
	dir := recoveryDir(t)
	c := connect(t, dir)
	c.check(openNotes, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(insert, `1`)
	c.check(`["commit"]`, `true`)
	c.close()
	return dir
}

func TestSnapshotRoundTrip(t *testing.T) {
	from, to := storedNotes(t), recoveryDir(t)
	file := filepath.Join(recoveryDir(t), "before release.hum")
	history := []byte(nextHistory)
	if err := Snapshot("backup", from, file, history); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(file, 0400); err != nil {
		t.Fatal(err)
	}
	if err := Snapshot("restore", to, file, history); err != nil {
		t.Fatal(err)
	}
	c := connect(t, to)
	c.check(`["status",`+nextHistory+`]`, `1`)
	c.check(`["migrate",`+nextHistory+`]`, `2`)
	c.check(`["open",`+nextHistory+`]`, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(queryNotes, `[{"body":"saved"},{"body":"seed"}]`)
	c.close()
	if err := Snapshot("restore", to, file, history); err == nil {
		t.Fatal("overwrote a migrated database")
	}
}

func TestSnapshotPragmaTableNames(t *testing.T) {
	from, to := recoveryDir(t), recoveryDir(t)
	const history = `[` + notes + `,{"id":"count","sql":"CREATE TABLE pragma_page_count(n INTEGER)"},{"id":"size","sql":"CREATE TABLE pragma_page_size(n INTEGER)"}]`
	c := connect(t, from)
	c.check(`["open",`+history+`]`, `true`)
	c.check(`["begin",false]`, `true`)
	c.check(insert, `1`)
	c.check(`["commit"]`, `true`)
	c.close()
	file := filepath.Join(recoveryDir(t), "snapshot")
	if err := Snapshot("backup", from, file, []byte(history)); err != nil {
		t.Fatal(err)
	}
	if err := Snapshot("restore", to, file, []byte(history)); err != nil {
		t.Fatal(err)
	}
	c = connect(t, to)
	c.check(`["open",`+history+`]`, `true`)
	c.check(`["begin",true]`, `true`)
	c.check(queryNotes, `[{"body":"saved"}]`)
}

// Deliver cancellation after the staged header has been written but before the
// next payload chunk. Synchronizing at a read boundary avoids polling a large
// file or racing a timer against the disk.
type interruptedInput struct {
	io.Reader
	cancel context.CancelFunc
}

func (r interruptedInput) Read(p []byte) (int, error) {
	r.cancel()
	return r.Reader.Read(p[:1])
}

func TestSnapshotInterruptedPublication(t *testing.T) {
	from := storedNotes(t)
	history := []byte(oldHistory)
	file := filepath.Join(recoveryDir(t), "snapshot")
	if err := Snapshot("backup", from, file, history); err != nil {
		t.Fatal(err)
	}
	steps, err := manifest(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, backup := range []bool{true, false} {
		source, name := file, "app.sqlite"
		if backup {
			source, name = filepath.Join(from, "app.sqlite"), "snapshot"
		}
		dir := recoveryDir(t)
		dest := filepath.Join(dir, name)
		target, err := os.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		in, size, err := snapshotInput(source, backup)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		stream := io.MultiReader(io.LimitReader(in, 100), interruptedInput{in, cancel})
		err = publishImage(ctx, target, dest, stream, size, backup, steps)
		cancel()
		in.Close()
		target.Close()
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("backup=%t: %v", backup, err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != 0 {
			t.Fatalf("interruption left %v: %v", entries, err)
		}
		if backup {
			err = Snapshot("backup", from, dest, history)
		} else {
			err = Snapshot("restore", dir, file, history)
		}
		if err != nil {
			t.Fatalf("could not retry after interruption: %v", err)
		}
	}
}
func TestSnapshotRejectsDamagedArtifact(t *testing.T) {
	from := storedNotes(t)
	file := filepath.Join(recoveryDir(t), "original")
	if err := Snapshot("backup", from, file, []byte(oldHistory)); err != nil {
		t.Fatal(err)
	}
	image, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	at := bytes.Index(image, []byte("saved"))
	if at < 0 {
		t.Fatal("missing fixture data")
	}
	changed := bytes.Clone(image)
	changed[at] ^= 1 // Still valid SQL data: integrity_check alone cannot detect this.
	for _, tc := range []struct {
		name     string
		data     []byte
		manifest string
	}{
		{"changed value", changed, oldHistory}, {"truncated", image[:len(image)-1], oldHistory},
		{"trailing byte", append(bytes.Clone(image), 0), oldHistory}, {"other history", image, strings.Replace(oldHistory, "STRICT", "STRICT ", 1)},
		{"short history", image, `[]`}, {"bad manifest", image, `[null]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := recoveryDir(t)
			input := filepath.Join(recoveryDir(t), "snapshot")
			if err := os.WriteFile(input, tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			if err := Snapshot("restore", dir, input, []byte(tc.manifest)); err == nil {
				t.Fatal("accepted invalid restore")
			}
			if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
				t.Fatalf("restore left %v: %v", entries, err)
			}
		})
	}
}

func TestSnapshotRejectsUnsafePaths(t *testing.T) {
	state, dest := storedNotes(t), recoveryDir(t)
	file := filepath.Join(dest, "copy")
	db := filepath.Join(state, "app.sqlite")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	backup := func() error { return Snapshot("backup", state, file, []byte(oldHistory)) }
	noBackup := func() {
		t.Helper()
		if err := backup(); err == nil {
			t.Fatal("published invalid backup")
		}
		if _, err := os.Lstat(file); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("unexpected destination", err)
		}
	}
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		must(os.WriteFile(db+suffix, []byte("recovery evidence"), 0600))
		noBackup()
		if data, err := os.ReadFile(db + suffix); err != nil || string(data) != "recovery evidence" {
			t.Fatal("changed sidecar")
		}
		must(os.Remove(db + suffix))
	}
	must(os.Link(db, db+".alias"))
	noBackup()
	must(os.Remove(db + ".alias"))
	must(os.Chmod(db, 0644))
	noBackup()
	must(os.Chmod(db, 0600))
	must(os.Chmod(dest, 0755))
	noBackup()
	must(os.Chmod(dest, 0700))
	must(os.WriteFile(file, []byte("keep"), 0600))
	if err := backup(); err == nil {
		t.Fatal("replaced backup")
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != "keep" {
		t.Fatal("lost backup")
	}
	must(os.Remove(file))
	must(os.Symlink(db, file))
	if err := backup(); err == nil {
		t.Fatal("replaced a symlink")
	}
	must(os.Remove(file))
	must(backup())
	empty := recoveryDir(t)
	alias := filepath.Join(dest, "alias")
	must(os.Link(file, alias))
	if err := Snapshot("restore", empty, alias, []byte(oldHistory)); err == nil {
		t.Fatal("restored hard-linked input")
	}
	must(os.Remove(alias))
	must(os.Symlink(file, alias))
	if err := Snapshot("restore", empty, alias, []byte(oldHistory)); err == nil {
		t.Fatal("restored symlink input")
	}
	must(os.Remove(alias))
	must(os.Symlink(dest, alias))
	if err := Snapshot("restore", empty, filepath.Join(alias, "copy"), []byte(oldHistory)); err == nil {
		t.Fatal("followed linked directory")
	}
	must(os.Remove(alias))
	must(os.WriteFile(filepath.Join(empty, ".keep"), []byte("x"), 0600))
	if err := Snapshot("restore", empty, file, []byte(oldHistory)); err == nil {
		t.Fatal("restored into non-empty directory")
	}
	if _, err := os.Lstat(filepath.Join(empty, "app.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected database", err)
	}
}

func TestSnapshotChecksSQLiteContent(t *testing.T) {
	for _, tc := range []struct{ name, sql string }{
		{"foreign database", `PRAGMA application_id=0`},
		{"foreign key violation", `PRAGMA foreign_keys=OFF; CREATE TABLE linked(n INTEGER REFERENCES notes(id)); INSERT INTO linked VALUES(91)`},
		{"check violation", `CREATE TABLE positive(n INTEGER CHECK(n>0)); PRAGMA ignore_check_constraints=ON; INSERT INTO positive VALUES(-1)`},
		{"divergent ledger", `UPDATE hum_migrations SET sql='other'`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := storedNotes(t)
			flag := makeFlag()
			defer flag.free()
			db, err := openDriver(filepath.Join(dir, "app.sqlite"), false, flag)
			if err != nil {
				t.Fatal(err)
			}
			err = db.exec(tc.sql)
			db.close()
			if err != nil {
				t.Fatal(err)
			}
			file := filepath.Join(recoveryDir(t), "copy")
			if err := Snapshot("backup", dir, file, []byte(oldHistory)); err == nil {
				t.Fatal("accepted invalid database")
			}
			if _, err := os.Lstat(file); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("published invalid database", err)
			}
		})
	}
}

func TestSnapshotDuringLaunch(t *testing.T) {
	if len(os.Args) > 5 && os.Args[len(os.Args)-2] == "--sqlite-socket" {
		// This is the supervisor's real child, before the first database connection.
		if err := Snapshot("restore", os.Args[len(os.Args)-4], os.Args[len(os.Args)-3], []byte(oldHistory)); err == nil {
			t.Fatal("restored into a running app's state")
		}
		return
	}
	state := recoveryDir(t)
	file := filepath.Join(recoveryDir(t), "copy")
	if err := Snapshot("backup", storedNotes(t), file, []byte(oldHistory)); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if code, err := Local(state, []string{exe, "-test.run=^TestSnapshotDuringLaunch$", "--", state, file}); code != 0 || err != nil {
		t.Fatal(code, err)
	}
	if err := Snapshot("restore", state, file, []byte(oldHistory)); err != nil {
		t.Fatal("state remained locked after exit:", err)
	}
}

func TestSnapshotAgainstSQLiteReader(t *testing.T) {
	// A separate process is important: POSIX record locks belong to processes.
	if len(os.Args) > 3 && os.Args[len(os.Args)-3] == "--snapshot-reader" {
		if err := Snapshot("backup", os.Args[len(os.Args)-2], os.Args[len(os.Args)-1], []byte(oldHistory)); err == nil {
			t.Fatal("backed up an open SQLite transaction")
		}
		return
	}
	dir := storedNotes(t)
	file := filepath.Join(recoveryDir(t), "copy")
	flag := makeFlag()
	defer flag.free()
	db, err := openDriver(filepath.Join(dir, "app.sqlite"), true, flag)
	if err != nil {
		t.Fatal(err)
	}
	defer db.close()
	if err := db.exec("BEGIN; SELECT * FROM notes"); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command(exe, "-test.run=^TestSnapshotAgainstSQLiteReader$", "--", "--snapshot-reader", dir, file).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
}
