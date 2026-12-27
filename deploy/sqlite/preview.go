package sqlite

import (
	"bufio"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"hash"
	"io"
	"math"
	"strconv"
	"strings"
)

// Preview serves one private in-memory session over LF-delimited JSON. Neither
// the peer nor the environment supplies a filename, socket, or storage root.
func Preview(in io.Reader, out io.Writer) error {
	cancel := makeFlag()
	if cancel.p == nil {
		return invalid
	}
	defer cancel.free()
	s := session{cancel: cancel, timeout: operationTimeout}
	defer func() { s.db.close() }()
	r := bufio.NewReaderSize(in, maxFrame+1)
	w := bufio.NewWriter(out)
	for {
		line, err := readFrame(r)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = w.Write(s.handle(line)); err != nil {
			return err
		}
		if err = w.WriteByte('\n'); err != nil {
			return err
		}
		if err = w.Flush(); err != nil {
			return err
		}
		if s.fatal {
			return invalid
		}
	}
}

func openPreview(steps []migration, cancel cancelFlag) (*database, error) {
	db, err := openMemory(cancel)
	if err != nil {
		return nil, err
	}
	// System SQLite builds, unlike the bundled build, may spill query sorts
	// and temporary tables to disk by default.
	if err = db.exec("PRAGMA temp_store=MEMORY"); err == nil {
		err = db.apply(steps, true)
	}
	if err != nil {
		db.close()
		return nil, err
	}
	return db, nil
}

// A trial consumes the transaction even when the team, SQL or scan is invalid.
// Never classify a poisoned transaction by comparing the already-restored data.
func (s *session) trial(args []json.RawMessage) ([]byte, error) {
	var team int64
	var proposed snapshot
	err := invalid
	if !s.failed && !s.db.idle() && len(args) == 1 {
		if id, e := strconv.ParseInt(string(args[0]), 10, 64); e == nil && id > 0 && id <= maxInt {
			team = id
			// A deferred constraint can reject COMMIT even when all statements
			// succeeded. Never certify a write the live request could not save.
			if err = s.db.checkForeignKeys(); err == nil {
				proposed, err = s.db.snapshot(team)
			}
		}
	}
	s.active = false
	if !s.db.idle() && !s.db.rollbackActive() {
		s.fatal = true // Closing the session is the only safe recovery.
		return nil, invalid
	}
	if err != nil {
		return nil, err
	}
	s.cancel.start(s.timeout)
	original, err := s.db.snapshot(team)
	if err != nil {
		return nil, err
	}
	if proposed[outside] != original[outside] {
		return []byte(`"outside"`), nil
	}
	if proposed[own] != original[own] {
		return []byte(`"scoped"`), nil
	}
	return []byte(`"unchanged"`), nil
}

const (
	outside = iota
	own
)

type snapshot [2][sha256.Size]byte

// Fingerprint the same table/row streams as the hosted preview, without
// retaining a second copy of every value. No app-issued DDL can change the
// table or column order between scans. Prefix each name and value with its
// type and length; embedded NULs and adjacent variable-width fields are data.
func (db *database) snapshot(team int64) (snapshot, error) {
	var result snapshot
	tables, err := db.prepare("PRAGMA main.table_list", nil)
	if err != nil {
		return result, err
	}
	defer tables.close()
	digests := [2]hash.Hash{sha256.New(), sha256.New()}
	for {
		ok, err := tables.next()
		if err != nil {
			return result, err
		}
		if !ok {
			break
		}
		v, err := tables.value(1, maxBytes)
		name, valid := v.(string)
		if err != nil || !valid {
			return result, invalid
		}
		kind, err := tables.value(2, maxBytes)
		if err != nil {
			return result, err
		}
		if strings.HasPrefix(name, "sqlite_") || name == "hum_migrations" || kind == "view" {
			continue
		}
		if kind != "table" {
			return result, invalid
		}
		if err := db.scanTable(name, team, digests); err != nil {
			return result, err
		}
	}
	for i, h := range digests {
		h.Sum(result[i][:0])
	}
	return result, nil
}

func (db *database) scanTable(name string, team int64, digests [2]hash.Hash) error {
	// Only the schema enumeration is privileged. The ordinary read policy
	// remains in force for table expressions, exactly as for an app query.
	if db.setPolicy(policyRead) != nil {
		return invalid
	}
	defer db.setPolicy(policyInternal)
	st, err := db.prepare(`SELECT * FROM main."`+strings.ReplaceAll(name, `"`, `""`)+`" NOT INDEXED`, nil)
	if err != nil {
		return err
	}
	defer st.close()
	key := "team_id"
	if name == "triage_workspaces" {
		key = "id"
	}
	n := st.count()
	ownerColumn := -1
	for i := range n {
		col, err := st.name(i)
		if err != nil {
			return err
		}
		if col == key {
			ownerColumn = i
		}
	}
	var header [9]byte
	header[0] = 'T'
	binary.BigEndian.PutUint64(header[1:], uint64(len(name)))
	label := []byte(name)
	for _, h := range digests {
		h.Write(header[:])
		h.Write(label)
	}
	for count := 0; ; count++ {
		ok, err := st.next()
		if !ok || err != nil {
			return err
		}
		if count == maxRows {
			return invalid
		}
		h := digests[outside]
		if ownerColumn >= 0 && st.kind(ownerColumn) == sqlInteger && st.integer(ownerColumn) == team {
			h = digests[own]
		}
		header[0] = 'R'
		binary.BigEndian.PutUint64(header[1:], uint64(n))
		h.Write(header[:])
		for i := range n {
			kind := st.kind(i)
			header[0] = byte(kind)
			var bits uint64
			var payload []byte
			switch kind {
			case sqlNull:
			case sqlInteger:
				bits = uint64(st.integer(i))
			case sqlFloat:
				bits = math.Float64bits(st.real(i))
			case sqlText, sqlBlob:
				payload, err = st.raw(i, kind)
				if err != nil {
					return err
				}
				bits = uint64(len(payload))
			default:
				return invalid
			}
			binary.BigEndian.PutUint64(header[1:], bits)
			h.Write(header[:])
			if len(payload) > 0 {
				h.Write(payload)
			}
		}
	}
}
