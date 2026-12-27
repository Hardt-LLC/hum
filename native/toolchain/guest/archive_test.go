package main

import (
	"archive/tar"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func sourceTar(t *testing.T, names ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, n := range names {
		if err := w.WriteHeader(&tar.Header{Name: n, Mode: 0777, Size: 3}); err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte("abc")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestSourceTarBoundary(t *testing.T) {
	valid := sourceTar(t, "app/src/main.rt")
	for label, b := range map[string][]byte{
		"missing terminator":         valid[:len(valid)-1024],
		"single zero block":          valid[:len(valid)-512],
		"fractional block":           append(bytes.Clone(valid), 0),
		"second archive":             append(bytes.Clone(valid), valid...),
		"source overwrites compiler": sourceTar(t, "app/src/../../external/compiler"),
		"duplicate":                  sourceTar(t, "app/src/main.rt", "app/src/main.rt"),
	} {
		t.Run(label, func(t *testing.T) {
			if err := unpack(t.TempDir(), bytes.NewReader(b), true); err == nil {
				t.Fatal("accepted invalid source disk")
			}
		})
	}
	root := t.TempDir()
	if err := unpack(root, bytes.NewReader(append(bytes.Clone(valid), make([]byte, 512)...)), true); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "app/src/main.rt"))
	if err != nil || string(got) != "abc" {
		t.Fatalf("extracted source = %q, %v", got, err)
	}
}
