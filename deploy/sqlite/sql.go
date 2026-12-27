package sqlite

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// SQLite storage class codes, also used as type tags in trial fingerprints.
const (
	sqlInteger = 1 + iota
	sqlFloat
	sqlText
	sqlBlob
	sqlNull
)

// Keep in the same order as enum hum_policy in driver.h.
type sqlPolicy int

const (
	policyInternal sqlPolicy = iota
	policyRead
	policyWrite
	policyDDL
	policyAlter
)

const maxBytes, maxRows, maxCalls, maxInt = 65536, 256, 128, 9007199254740991

var invalid = errors.New("invalid SQL operation")
var foreignKeyConstraint = errors.New("foreign key constraint")
var verbs = map[string]*regexp.Regexp{
	"query":   regexp.MustCompile(`(?i)^SELECT\b`),
	"execute": regexp.MustCompile(`(?i)^(INSERT|UPDATE|DELETE)\b`),
	"migrate": regexp.MustCompile(`(?i)^(CREATE\s+(TABLE|(UNIQUE\s+)?INDEX)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX)|INSERT|UPDATE|DELETE)\b`),
}
var (
	literal   = regexp.MustCompile(`'(?:[^']|'')*'`)
	forbidden = regexp.MustCompile("(?is)['\"`\\[\\]:@$]|--|/\\*|;.|\\?\\d|\\b(?:ROLLBACK|WITH)\\b|\\btemp\\s*\\.")
	returning = regexp.MustCompile(`(?i)\bRETURNING\b`)
	ddl       = regexp.MustCompile(`(?i)^(CREATE|DROP|ALTER)\b`)
	catalog   = regexp.MustCompile(`(?i)\bsqlite_(?:master|schema|temp_master|temp_schema)\b`)
	bigint    = regexp.MustCompile(`(?i)^(ALTER\s+TABLE\s+[a-z_]\w*\s+ADD\s+COLUMN\s+[a-z_]\w*\s+)BIGINT(\s|;|$)`)
)

func validateSQL(mode, sql string, count int) (string, error) {
	if len(sql) > 8192 || strings.IndexByte(sql, 0) >= 0 {
		return "", invalid
	}
	source := strings.TrimSpace(sql)
	// SQLite recognizes single-quoted identifiers in table position. Keep the
	// reserved schema names visible while masking punctuation in all literals.
	tokens := literal.ReplaceAllStringFunc(source, func(s string) string {
		name := s[1 : len(s)-1]
		if strings.EqualFold(name, "temp") {
			return "temp"
		}
		return "#"
	})
	if !verbs[mode].MatchString(tokens) || forbidden.MatchString(tokens) || strings.Count(tokens, "?") != count || mode != "query" && returning.MatchString(tokens) {
		return "", invalid
	}
	if mode == "migrate" && ddl.MatchString(tokens) {
		// DDL itself needs catalog access. Do not grant those internal reads
		// to an explicit SELECT in CREATE TABLE ... AS SELECT.
		catalogTokens := literal.ReplaceAllStringFunc(source, func(s string) string {
			if catalog.MatchString(s[1 : len(s)-1]) {
				return s
			}
			return "#"
		})
		if catalog.MatchString(catalogTokens) && regexpSelect.MatchString(tokens) {
			return "", invalid
		}
		source = bigint.ReplaceAllString(source, "${1}INTEGER${2}")
	}
	return source, nil
}

var regexpSelect = regexp.MustCompile(`(?i)\bSELECT\b`)

// Recovery gets its own bounded window even when the statement timed out.
// ROLLBACK must actually succeed; an ambiguous COMMIT cannot be resolved by
// merely observing that SQLite is now idle.
func (db *database) rollbackActive() bool {
	db.cancel.start(time.Second)
	return db.exec("ROLLBACK") == nil && db.idle()
}

func (s *statement) value(i, budget int) (any, error) {
	switch s.kind(i) {
	case sqlNull:
		return nil, nil
	case sqlInteger:
		n := s.integer(i)
		if n >= -maxInt && n <= maxInt {
			return n, nil
		}
	case sqlText:
		b, err := s.raw(i, sqlText)
		if err == nil && len(b) <= budget && utf8.Valid(b) {
			return string(b), nil
		}
	}
	return nil, invalid
}
func (db *database) scalar(sql string) (any, error) {
	s, err := db.prepare(sql, nil)
	if err != nil {
		return nil, err
	}
	defer s.close()
	if ok, err := s.next(); err != nil || !ok {
		return nil, invalid
	}
	return s.value(0, maxBytes)
}

// Append the compact JSON spelling used by the Rattle/host byte budget. In
// particular '<', '&' and Unicode line separators are not HTML escapes.
func appendText(b []byte, s string) []byte {
	const hex = "0123456789abcdef"
	b = append(b, '"')
	start := 0
	for i := range len(s) {
		x := s[i]
		if x >= 0x20 && x != '"' && x != '\\' {
			continue
		}
		b = append(b, s[start:i]...)
		b = append(b, '\\')
		start = i + 1
		switch x {
		case '"', '\\':
			b = append(b, x)
		case '\n':
			b = append(b, 'n')
		case '\r':
			b = append(b, 'r')
		case '\t':
			b = append(b, 't')
		case '\b':
			b = append(b, 'b')
		case '\f':
			b = append(b, 'f')
		default:
			b = append(b, 'u', '0', '0', hex[x>>4], hex[x&15])
		}
	}
	b = append(b, s[start:]...)
	return append(b, '"')
}
func (s *statement) rows() ([]byte, error) {
	n := s.count()
	keys := make([][]byte, n)
	seen := make(map[string]bool, n)
	for i := range n {
		name, err := s.name(i)
		if err != nil {
			return nil, invalid
		}
		if seen[name] || !utf8.ValidString(name) {
			return nil, invalid
		}
		seen[name] = true
		keys[i] = append(appendText(nil, name), ':')
	}
	out := []byte{'['}
	for count := 0; ; count++ {
		ok, err := s.next()
		if err != nil {
			return nil, err
		}
		if !ok {
			return append(out, ']'), nil
		}
		if count == maxRows {
			return nil, invalid
		}
		if count > 0 {
			out = append(out, ',')
		}
		out = append(out, '{')
		for i, key := range keys {
			if i > 0 {
				out = append(out, ',')
			}
			out = append(out, key...)
			v, err := s.value(i, maxBytes-2-len(out))
			if err != nil {
				return nil, err
			}
			switch x := v.(type) {
			case nil:
				out = append(out, "null"...)
			case int64:
				out = strconv.AppendInt(out, x, 10)
			case string:
				out = appendText(out, x)
			}
			if len(out) > maxBytes-2 {
				return nil, invalid
			}
		}
		out = append(out, '}')
	}
}
func (db *database) operation(mode, sql string, args []any) ([]byte, error) {
	source, err := validateSQL(mode, sql, len(args))
	if err != nil {
		return nil, err
	}
	policy := policyWrite
	if mode == "query" {
		policy = policyRead
	} else if mode == "migrate" && ddl.MatchString(source) {
		policy = policyDDL
		if strings.EqualFold(source[:5], "ALTER") {
			policy = policyAlter
		}
	}
	if db.setPolicy(policy) != nil {
		return nil, invalid
	}
	defer db.setPolicy(policyInternal)
	s, err := db.prepare(source, args)
	if err != nil {
		return nil, err
	}
	defer s.close()
	if mode == "query" {
		if !s.readOnly() {
			return nil, invalid
		}
		return s.rows()
	}
	if ok, err := s.next(); ok || err != nil {
		return nil, invalid
	}
	count := db.changes()
	if count < 0 || count > 0xffffffff {
		return nil, invalid
	}
	return strconv.AppendInt(nil, count, 10), nil
}

const applicationID = 0x48756d33
const ledger = "CREATE TABLE hum_migrations (step INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sql TEXT NOT NULL) STRICT"

type migration struct{ id, sql string }

func (db *database) history(steps []migration) (int, error) {
	for _, check := range []struct {
		sql  string
		want any
	}{
		{"PRAGMA application_id", int64(applicationID)},
		{"PRAGMA journal_mode", "delete"},
		{"SELECT sql FROM sqlite_schema WHERE name='hum_migrations' AND type='table'", ledger},
		// Neither hosted nor native Hum can declare a view or trigger. In
		// particular, never fire an externally added trigger on the ledger.
		{"SELECT count(*) FROM sqlite_schema WHERE type IN ('trigger','view')", int64(0)},
	} {
		v, err := db.scalar(check.sql)
		if err != nil || v != check.want {
			return 0, invalid
		}
	}
	s, err := db.prepare("SELECT step,id,sql FROM hum_migrations ORDER BY step", nil)
	if err != nil {
		return 0, err
	}
	defer s.close()
	for i := 0; ; i++ {
		ok, err := s.next()
		if err != nil {
			return 0, err
		}
		if !ok {
			return i, nil
		}
		if i >= len(steps) {
			return 0, invalid
		}
		for col, want := range []any{int64(i + 1), steps[i].id, steps[i].sql} {
			v, err := s.value(col, 8192)
			if err != nil || v != want {
				return 0, invalid
			}
		}
	}
}
func (db *database) apply(steps []migration, fresh bool) error {
	if err := db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE"); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed && !db.idle() {
			db.rollbackActive()
		}
	}()
	var next int
	if fresh {
		if err := db.exec("PRAGMA application_id=0x48756d33; " + ledger); err != nil {
			return err
		}
	} else {
		var err error
		next, err = db.history(steps)
		if err != nil {
			return err
		}
	}
	for i := next; i < len(steps); i++ {
		step := steps[i]
		if _, err := db.operation("migrate", step.sql, nil); err != nil {
			return err
		}
		s, err := db.prepare("INSERT INTO hum_migrations(step,id,sql) VALUES (?,?,?)", []any{int64(i + 1), step.id, step.sql})
		if err != nil {
			return err
		}
		ok, err := s.next()
		s.close()
		if ok || err != nil {
			return invalid
		}
	}
	if err := db.exec("COMMIT"); err != nil {
		return err
	}
	committed = true
	return nil
}

func (db *database) checkForeignKeys() error {
	s, err := db.prepare("PRAGMA foreign_key_check", nil)
	if err != nil {
		return err
	}
	defer s.close()
	if row, err := s.next(); row || err != nil {
		return errors.New("SQLite foreign key check failed")
	}
	return nil
}
