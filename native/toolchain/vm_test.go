package toolchain

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPreviewMode(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	base := filepath.Join(home, ".local", "share", "hum")
	apple := runtime.GOOS == "darwin" && runtime.GOARCH == "arm64"
	recommended := "--vm"
	if apple {
		recommended = "--mac-native"
	}
	check := func(mode string, installed bool) {
		t.Helper()
		got, found := PreviewMode()
		if got != mode || found != installed {
			t.Fatalf("got %q, %t; want %q, %t", got, found, mode, installed)
		}
	}
	check(recommended, false)
	if _, err := os.Stat(filepath.Join(home, ".local")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("discovery created an installation tree")
	}
	place := func(slot string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(base, slot), 0700); err != nil {
			t.Fatal(err)
		}
	}
	place("vm-obsolete")
	place(".install-mac-partial")
	check(recommended, false)
	place(vmDirectory)
	check("--vm", true)
	// An upgrade must not silently move an existing Mac build into a VM.
	for _, slot := range []string{
		"mac-v0.1.0-alpha.37-darwin-arm64",
		"mac-v0.1.0-alpha.54-darwin-arm64",
		"mac-v0.1.0-alpha.60-darwin-arm64",
		macCompiler.directory,
	} {
		place(slot)
		if apple {
			check("--mac", true)
			if slot != macCompiler.directory && os.Geteuid() != 0 {
				if code, _ := PreviewStatus("--mac"); code != "compiler_missing" {
					t.Fatalf("old slot %q should suggest the new compiler, got %s", slot, code)
				}
			}
		} else {
			check("--vm", true)
		}
		if err := os.Remove(filepath.Join(base, slot)); err != nil {
			t.Fatal(err)
		}
	}
	place(macCompiler.directory)
	// A damaged higher-priority slot must reach verification, not silently
	// fall through to a working compiler or the bundled app.
	if err := os.Symlink("missing", filepath.Join(base, macBackend.directory)); err != nil {
		t.Fatal(err)
	}
	check(recommended, true)
}

func TestPreviewStatus(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		if code, _ := PreviewStatus("--mac"); code != "unsupported_platform" {
			t.Fatalf("suggested a Mac installation on another platform: %s", code)
		}
	}
	mode, _ := PreviewMode()
	code, _ := PreviewStatus(mode)
	if os.Geteuid() == 0 {
		if code != "unprivileged_user_required" {
			t.Fatal(code)
		}
		return
	}
	if runtime.GOOS == "linux" {
		if _, err := os.Stat(linuxRunner); errors.Is(err, os.ErrNotExist) {
			if code != "vm_runner_missing" {
				t.Fatal(code)
			}
			return
		}
	}
	if code != "compiler_missing" {
		t.Fatalf("fresh home: %s", code)
	}
	base := filepath.Join(home, ".local/share/hum")
	if _, err := os.Stat(base); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("preflight created a kit directory")
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		t.Fatal(err)
	}
	slot := vmDirectory
	if mode == "--mac-native" {
		slot = macBackend.directory
	}
	if err := os.Symlink("private-contents", filepath.Join(base, slot)); err != nil {
		t.Fatal(err)
	}
	code, message := PreviewStatus(mode)
	if code != "compiler_unverified" || strings.Contains(message, home) || strings.Contains(message, "private-contents") {
		t.Fatalf("broken kit was treated as absent or exposed private details: %s %s", code, message)
	}
}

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
