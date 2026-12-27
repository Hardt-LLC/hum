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
	"time"
	"unsafe"
)

type cancelFlag struct{ p *C.hum_cancel }

func makeFlag() cancelFlag                      { return cancelFlag{C.hum_cancel_new()} }
func (c cancelFlag) stop()                      { C.hum_cancel_stop(c.p) }
func (c cancelFlag) free()                      { C.free(unsafe.Pointer(c.p)) }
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
func (s *statement) count() int { return int(C.sqlite3_column_count(s.p)) }
func (s *statement) name(i int) (string, error) {
	p := C.sqlite3_column_name(s.p, C.int(i))
	if p == nil {
		return "", invalid
	}
	return C.GoString(p), nil
}
func (s *statement) kind(i int) int      { return int(C.sqlite3_column_type(s.p, C.int(i))) }
func (s *statement) integer(i int) int64 { return int64(C.sqlite3_column_int64(s.p, C.int(i))) }
func (s *statement) real(i int) float64  { return float64(C.sqlite3_column_double(s.p, C.int(i))) }
func (s *statement) raw(i, kind int) ([]byte, error) {
	col := C.int(i)
	var p unsafe.Pointer
	if kind == sqlText {
		p = unsafe.Pointer(C.sqlite3_column_text(s.p, col))
	} else {
		p = C.sqlite3_column_blob(s.p, col)
	}
	if p == nil && (kind == sqlText || C.sqlite3_errcode(C.sqlite3_db_handle(s.p)) == C.SQLITE_NOMEM) {
		return nil, invalid
	}
	return unsafe.Slice((*byte)(p), int(C.sqlite3_column_bytes(s.p, col))), nil
}
func (s *statement) readOnly() bool { return C.sqlite3_stmt_readonly(s.p) != 0 }
func (db *database) changes() int64 { return int64(C.sqlite3_changes64(db.p)) }
func (db *database) setPolicy(p sqlPolicy) error {
	if C.hum_policy(db.p, C.enum_hum_policy(p)) != C.SQLITE_OK {
		return invalid
	}
	return nil
}
func openMemory(cancel cancelFlag) (*database, error) { return openDriver(":memory:", false, cancel) }
