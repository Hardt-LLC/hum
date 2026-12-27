package toolchain

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

func TestCompilerDisk(t *testing.T) {
	payload := append([]byte("\x7fELF\x02\x01\x01"), make([]byte, 100)...)
	payload[18] = 62 // EM_X86_64
	for _, tc := range []struct {
		name, magic   string
		body          []byte
		length        uint64
		corrupt, pass bool
	}{
		{"candidate", "HUMVM001", payload, uint64(len(payload)), false, true},
		{"guest error", "HUMERR01", []byte("theorem failed"), 14, false, false},
		{"truncated", "HUMVM001", payload, 1024, false, false},
		{"overflow", "HUMVM001", payload, ^uint64(0), false, false},
		{"empty", "HUMVM001", nil, 0, false, false},
		{"wrong protocol", "HUMVM999", payload, uint64(len(payload)), false, false},
		{"changed", "HUMVM001", payload, uint64(len(payload)), true, false},
		{"not ELF", "HUMVM001", []byte("wrong result"), 12, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, err := os.CreateTemp(t.TempDir(), "disk-")
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			var head [48]byte
			copy(head[:], tc.magic)
			binary.BigEndian.PutUint64(head[8:], tc.length)
			sum := sha256.Sum256(tc.body)
			copy(head[16:], sum[:])
			if tc.corrupt {
				head[16] ^= 1
			}
			if _, err := f.Write(append(append(head[:], tc.body...), 1, 2)); err != nil {
				t.Fatal(err)
			}
			n, err := readVerdict(f)
			if (err == nil) != tc.pass {
				t.Fatalf("length %d: %v", n, err)
			}
			if tc.magic == "HUMERR01" && !strings.Contains(err.Error(), "theorem failed") {
				t.Fatalf("lost compiler diagnostic: %v", err)
			}
			if tc.pass {
				got, err := io.ReadAll(f)
				if err != nil || n != int64(len(payload)) || !bytes.Equal(got, payload) {
					t.Fatalf("worker received %d bytes including framing or padding: %v", len(got), err)
				}
			}
		})
	}
}

func TestCompilerInputPins(t *testing.T) {
	r := privateRoot(t)
	if err := r.WriteFile("vfkit", []byte("abcd"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := r.Symlink("vfkit", "alias"); err != nil {
		t.Fatal(err)
	}
	const sum = "88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589"
	if err := verifyVMFile(r, "vfkit", 4, sum); err != nil {
		t.Fatal(err)
	}
	if err := verifyVMFile(r, "alias", 4, sum); err == nil {
		t.Fatal("accepted linked VM helper")
	}
	if err := r.WriteFile("vfkit", []byte("dbca"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := verifyVMFile(r, "vfkit", 4, sum); !errors.Is(err, errIntegrity) {
		t.Fatalf("accepted same-size modified helper: %v", err)
	}
}
