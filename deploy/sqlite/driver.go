package sqlite

/*
#cgo !bundled LDFLAGS: -lsqlite3
#cgo bundled CFLAGS: -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DQS=0 -DSQLITE_TEMP_STORE=3 -DSQLITE_DEFAULT_MEMSTATUS=0
#cgo bundled LDFLAGS: -lm
#include <stdlib.h>
#include "driver.h"
*/
import "C"

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
	"unsafe"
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

type cancelFlag struct{ p *C.hum_cancel }

func makeFlag() cancelFlag { return cancelFlag{C.hum_cancel_new()} }
func (c cancelFlag) stop() { C.hum_cancel_stop(c.p) }
func (c cancelFlag) free() { C.free(unsafe.Pointer(c.p)) }
func (c cancelFlag) start(budget time.Duration) { C.hum_deadline(c.p, C.sqlite3_int64(budget)) }

func publish(from, to string) error {
	src := C.CString(from)
	defer C.free(unsafe.Pointer(src))
	dst := C.CString(to)
	defer C.free(unsafe.Pointer(dst))
	if rc, err := C.hum_publish(src, dst); rc != 0 {
		return err
	}
	return nil
}

type database struct {
	p      *C.sqlite3
	cancel cancelFlag
}

func openDriver(path string, readOnly bool, cancel cancelFlag) (*database, error) {
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))
	flags := C.int(C.SQLITE_OPEN_READWRITE | C.SQLITE_OPEN_NOFOLLOW | C.SQLITE_OPEN_NOMUTEX | C.SQLITE_OPEN_PRIVATECACHE)
	if readOnly {
		flags = C.SQLITE_OPEN_READONLY | C.SQLITE_OPEN_NOFOLLOW | C.SQLITE_OPEN_NOMUTEX | C.SQLITE_OPEN_PRIVATECACHE
	}
	db := &database{cancel: cancel}
	if C.sqlite3_open_v2(name, &db.p, flags, nil) != C.SQLITE_OK || C.hum_configure(db.p, cancel.p) != C.SQLITE_OK {
		db.close()
		return nil, invalid
	}
	return db, nil
}
func (db *database) close() {
	if db != nil && db.p != nil {
		C.sqlite3_close(db.p)
		db.p = nil
	}
}
func (db *database) exec(sql string) error {
	s := C.CString(sql)
	defer C.free(unsafe.Pointer(s))
	switch C.hum_exec(db.p, db.cancel.p, s) {
	case C.SQLITE_OK:
		return nil
	case C.SQLITE_CONSTRAINT_FOREIGNKEY:
		return foreignKeyConstraint
	default:
		return invalid
	}
}

func (db *database) idle() bool { return C.sqlite3_get_autocommit(db.p) != 0 }

// Recovery gets its own bounded window even when the statement timed out.
// ROLLBACK must actually succeed; an ambiguous COMMIT cannot be resolved by
// merely observing that SQLite is now idle.
func (db *database) rollbackActive() bool {
	db.cancel.start(time.Second)
	return db.exec("ROLLBACK") == nil && db.idle()
}

type statement struct{ p *C.sqlite3_stmt }

func (db *database) prepare(sql string, args []any) (*statement, error) {
	s := C.CString(sql)
	defer C.free(unsafe.Pointer(s))
	st := new(statement)
	if C.hum_prepare(db.p, db.cancel.p, s, C.int(len(sql)), &st.p) != C.SQLITE_OK {
		return nil, invalid
	}
	if len(args) != int(C.sqlite3_bind_parameter_count(st.p)) {
		st.close()
		return nil, invalid
	}
	for i, x := range args {
		var rc C.int
		slot := C.int(i + 1)
		switch v := x.(type) {
		case nil:
			rc = C.sqlite3_bind_null(st.p, slot)
		case int64:
			rc = C.sqlite3_bind_int64(st.p, slot, C.sqlite3_int64(v))
		case string:
			text := C.CString(v)
			rc = C.hum_bind_text(st.p, slot, text, C.int(len(v)))
			C.free(unsafe.Pointer(text))
		default:
			rc = C.SQLITE_MISMATCH
		}
		if rc != C.SQLITE_OK {
			st.close()
			return nil, invalid
		}
	}
	return st, nil
}
func (s *statement) close() { C.sqlite3_finalize(s.p) }
func (s *statement) next() (bool, error) {
	switch C.sqlite3_step(s.p) {
	case C.SQLITE_ROW:
		return true, nil
	case C.SQLITE_DONE:
		return false, nil
	}
	return false, invalid
}
func (s *statement) value(i, budget int) (any, error) {
	col := C.int(i)
	switch C.sqlite3_column_type(s.p, col) {
	case C.SQLITE_NULL:
		return nil, nil
	case C.SQLITE_INTEGER:
		n := int64(C.sqlite3_column_int64(s.p, col))
		if n >= -maxInt && n <= maxInt {
			return n, nil
		}
	case C.SQLITE_TEXT:
		p := C.sqlite3_column_text(s.p, col)
		n := int(C.sqlite3_column_bytes(s.p, col))
		if p != nil && n <= budget {
			s := C.GoStringN((*C.char)(unsafe.Pointer(p)), C.int(n))
			if utf8.ValidString(s) {
				return s, nil
			}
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
	n := int(C.sqlite3_column_count(s.p))
	keys := make([][]byte, n)
	seen := make(map[string]bool, n)
	for i := range n {
		p := C.sqlite3_column_name(s.p, C.int(i))
		if p == nil {
			return nil, invalid
		}
		name := C.GoString(p)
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
	policy := C.enum_hum_policy(C.HUM_WRITE)
	if mode == "query" {
		policy = C.HUM_READ
	} else if mode == "migrate" && ddl.MatchString(source) {
		policy = C.HUM_DDL
		if strings.EqualFold(source[:5], "ALTER") {
			policy = C.HUM_ALTER
		}
	}
	if C.hum_policy(db.p, policy) != C.SQLITE_OK {
		return nil, invalid
	}
	defer C.hum_policy(db.p, C.HUM_INTERNAL)
	s, err := db.prepare(source, args)
	if err != nil {
		return nil, err
	}
	defer s.close()
	if mode == "query" {
		if C.sqlite3_stmt_readonly(s.p) == 0 {
			return nil, invalid
		}
		return s.rows()
	}
	if ok, err := s.next(); ok || err != nil {
		return nil, invalid
	}
	count := int64(C.sqlite3_changes64(db.p))
	if count < 0 || count > 0xffffffff {
		return nil, invalid
	}
	return strconv.AppendInt(nil, count, 10), nil
}
