package main

import (
	"archive/tar"
	"bytes"
	"io"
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
			if err := unpack(t.TempDir(), bytes.NewReader(b), nil); err == nil {
				t.Fatal("accepted invalid source disk")
			}
		})
	}
	root := t.TempDir()
	if err := unpack(root, bytes.NewReader(append(bytes.Clone(valid), make([]byte, 512)...)), nil); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "app/src/main.rt"))
	if err != nil || string(got) != "abc" {
		t.Fatalf("extracted source = %q, %v", got, err)
	}
}

func TestProofInputsDoNotOverlapInRAM(t *testing.T) {
	root := t.TempDir()
	const first, last, shared = "external/library/core.contracts", "external/library/core.theorem", "external/lib.rtb"
	image := sourceTar(t, first, last, shared)
	// Distinct payloads ensure the deferred offset isn't another member's.
	copy(image[3*512:], "xyz")
	disk := bytes.NewReader(image)
	var files proofFiles
	if err := unpack(root, disk, &files); err != nil {
		t.Fatal(err)
	}
	check := func(present, missing string) {
		t.Helper()
		for _, name := range []string{present, shared} {
			b, err := os.ReadFile(filepath.Join(root, name))
			want := "abc"
			if name == last {
				want = "xyz"
			}
			if err != nil || string(b) != want {
				t.Fatalf("wrong proof data %s: %q, %v", name, b, err)
			}
		}
		if _, err := os.Stat(filepath.Join(root, missing)); !os.IsNotExist(err) {
			t.Fatalf("unneeded proof data %s still in RAM: %v", missing, err)
		}
	}
	check(first, last)
	if _, err := disk.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	if err := files.forVerdict(disk); err != nil {
		t.Fatal(err)
	}
	check(last, first)
}
