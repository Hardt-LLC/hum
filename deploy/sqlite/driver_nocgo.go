//go:build !cgo

package sqlite

import (
	"context"
	"errors"
	"iter"
	"math/bits"
	"time"

	sqlite3 "github.com/ncruces/go-sqlite3"
)

// Preview is single-threaded. Each operation replaces its deadline; a failed
// write gets a separate, short rollback window even after interruption.
type deadline struct {
	ctx    context.Context
	cancel context.CancelFunc
}

type cancelFlag struct{ p *deadline }

func makeFlag() cancelFlag { return cancelFlag{&deadline{ctx: context.Background()}} }
func (c cancelFlag) free() {
	if c.p.cancel != nil {
		c.p.cancel()
	}
}
func (c cancelFlag) start(budget time.Duration) {
	c.free()
	c.p.ctx, c.p.cancel = context.WithTimeout(context.Background(), budget)
}

type database struct {
	p      *sqlite3.Conn
	cancel cancelFlag
}

func openMemory(cancel cancelFlag) (*database, error) {
	// The caller cannot supply a filename, VFS, URI parameter or extension.
	p, err := sqlite3.OpenContext(cancel.p.ctx, ":memory:")
	if err != nil {
		return nil, err
	}
	p.Limit(sqlite3.LIMIT_LENGTH, 8*1024*1024)
	p.Limit(sqlite3.LIMIT_ATTACHED, 0)
	if _, err = p.Config(sqlite3.DBCONFIG_DEFENSIVE, true); err == nil {
		_, err = p.Config(sqlite3.DBCONFIG_TRUSTED_SCHEMA, false)
	}
	if err == nil {
		err = p.CreateAggregateFunction("hum_sum", 1, sqlite3.DIRECTONLY, humSum)
	}
	if err != nil {
		p.Close()
		return nil, err
	}
	return &database{p, cancel}, nil
}

// As in driver.c, at most INT64_MAX int64 inputs fit exactly in a signed
// 128-bit accumulator. Only the final (not intermediate) sum is range checked.
func humSum(ctx *sqlite3.Context, rows iter.Seq[[]sqlite3.Value]) {
	var hi, lo uint64
	var seen, invalid bool
	for row := range rows {
		v := row[0]
		switch v.Type() {
		case sqlite3.NULL:
		case sqlite3.INTEGER:
			n := v.Int64()
			var carry uint64
			lo, carry = bits.Add64(lo, uint64(n), 0)
			hi += uint64(n>>63) + carry
			seen = true
		default:
			invalid = true
		}
	}
	n := int64(lo)
	if seen && !invalid && hi == uint64(n>>63) && n >= -maxInt && n <= maxInt {
		ctx.ResultInt64(n)
	}
}

func (db *database) close() {
	if db != nil {
		db.p.Close()
	}
}
func (db *database) idle() bool     { return db.p.GetAutocommit() }
func (db *database) changes() int64 { return db.p.Changes() }
func (db *database) exec(sql string) error {
	db.p.SetInterrupt(db.cancel.p.ctx)
	err := db.p.Exec(sql)
	if errors.Is(err, sqlite3.CONSTRAINT_FOREIGNKEY) {
		return foreignKeyConstraint
	}
	return err
}

type statement struct{ p *sqlite3.Stmt }

func (db *database) prepare(sql string, args []any) (*statement, error) {
	db.p.SetInterrupt(db.cancel.p.ctx)
	p, tail, err := db.p.Prepare(sql)
	if err != nil || p == nil {
		return nil, invalid
	}
	if tail != "" || p.BindCount() != len(args) {
		p.Close()
		return nil, invalid
	}
	for i, x := range args {
		switch v := x.(type) {
		case nil:
			err = p.BindNull(i + 1)
		case int64:
			err = p.BindInt64(i+1, v)
		case string:
			err = p.BindText(i+1, v)
		default:
			err = invalid
		}
		if err != nil {
			p.Close()
			return nil, err
		}
	}
	return &statement{p}, nil
}
func (s *statement) close()                     { s.p.Close() }
func (s *statement) next() (bool, error)        { ok := s.p.Step(); return ok, s.p.Err() }
func (s *statement) count() int                 { return s.p.ColumnCount() }
func (s *statement) name(i int) (string, error) { name := s.p.ColumnName(i); return name, s.p.Err() }
func (s *statement) kind(i int) int             { return int(s.p.ColumnType(i)) }
func (s *statement) integer(i int) int64        { return s.p.ColumnInt64(i) }
func (s *statement) real(i int) float64         { return s.p.ColumnFloat(i) }
func (s *statement) readOnly() bool             { return s.p.ReadOnly() }
func (s *statement) raw(i, kind int) ([]byte, error) {
	if kind == sqlText {
		b := s.p.ColumnRawText(i)
		if b == nil {
			return nil, invalid
		}
		return b, s.p.Err()
	}
	b := s.p.ColumnRawBlob(i)
	return b, s.p.Err()
}

// SQLite identifiers use ASCII case folding, not Unicode case folding.
func named(name, lower string) bool {
	if len(name) != len(lower) {
		return false
	}
	for i := range len(name) {
		c := name[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lower[i] {
			return false
		}
	}
	return true
}

func (db *database) setPolicy(p sqlPolicy) error {
	if p == policyInternal {
		return db.p.SetAuthorizer(nil)
	}
	return db.p.SetAuthorizer(p.authorize)
}

// Same SQLite authorizer contract as authorize in driver.c. Deny unknown
// actions, attached/temporary schemas, stored SQL, and access to the ledger.
func (p sqlPolicy) authorize(action sqlite3.AuthorizerActionCode, a, b, schema, origin string) sqlite3.AuthorizerReturnCode {
	alter := p == policyAlter
	ddl := alter || p == policyDDL
	if origin != "" || schema != "" && !named(schema, "main") && !(alter && named(schema, "temp") && named(a, "sqlite_temp_master")) {
		return sqlite3.AUTH_DENY
	}
	table := a
	switch action {
	case sqlite3.AUTH_ALTER_TABLE, sqlite3.AUTH_CREATE_INDEX, sqlite3.AUTH_DROP_INDEX:
		table = b
	}
	if named(table, "hum_migrations") {
		return sqlite3.AUTH_DENY
	}
	catalog := named(a, "sqlite_master") || named(a, "sqlite_schema")
	switch action {
	case sqlite3.AUTH_SELECT:
		return sqlite3.AUTH_OK
	case sqlite3.AUTH_FUNCTION:
		if !named(b, "load_extension") && !named(b, "readfile") && !named(b, "writefile") && !named(b, "fts3_tokenizer") {
			return sqlite3.AUTH_OK
		}
	case sqlite3.AUTH_READ:
		if named(a, "sqlite_dbpage") || named(a, "sqlite_dbdata") || named(a, "sqlite_dbptr") || named(a, "dbstat") {
			return sqlite3.AUTH_DENY
		}
		pragma := len(a) >= 7 && named(a[:7], "pragma_")
		if (!catalog || ddl) && (!pragma || alter && named(a, "pragma_quick_check")) {
			return sqlite3.AUTH_OK
		}
	case sqlite3.AUTH_INSERT, sqlite3.AUTH_UPDATE, sqlite3.AUTH_DELETE:
		if p != policyRead && (!catalog || ddl) {
			return sqlite3.AUTH_OK
		}
	case sqlite3.AUTH_PRAGMA:
		if alter && named(a, "quick_check") && b != "" && !named(b, "hum_migrations") {
			return sqlite3.AUTH_OK
		}
	case sqlite3.AUTH_CREATE_TABLE, sqlite3.AUTH_CREATE_INDEX, sqlite3.AUTH_DROP_TABLE, sqlite3.AUTH_DROP_INDEX, sqlite3.AUTH_REINDEX, sqlite3.AUTH_ALTER_TABLE:
		if ddl {
			return sqlite3.AUTH_OK
		}
	}
	return sqlite3.AUTH_DENY
}
