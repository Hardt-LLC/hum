package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestUpgradeKeepsBothVersionsWhenRollbackWouldOverwriteAnEdit(t *testing.T) {
	t.Chdir(tempPath(t))
	if err := os.WriteFile("hum", []byte("original"), 0700); err != nil {
		t.Fatal(err)
	}
	r, err := os.OpenRoot(".")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	change := upgradeChange{
		path:   "hum",
		before: fmt.Sprintf("%x", sha256.Sum256([]byte("original"))),
		data:   []byte("replacement"),
	}
	err = applyUpgrade(r, []upgradeChange{change}, func() error {
		if err := os.WriteFile("hum", []byte("editor save"), 0700); err != nil {
			t.Fatal(err)
		}
		return errors.New("changed during verification")
	})
	if !errors.Is(err, errUpgradeRecovery) {
		t.Fatalf("missing recovery warning: %v", err)
	}
	for name, want := range map[string]string{"hum": "editor save", ".hum-upgrade/old-hum": "original"} {
		if b, err := os.ReadFile(name); err != nil || string(b) != want {
			t.Fatalf("%s: %q, %v", name, b, err)
		}
	}
}

func TestUpgradeRollback(t *testing.T) {
	for _, race := range []string{"changed", "created", "linked", "late save", "none"} {
		t.Run(race, func(t *testing.T) {
			t.Chdir(tempPath(t))
			if err := os.Mkdir("host", 0700); err != nil {
				t.Fatal(err)
			}
			write := func(name, text string) {
				t.Helper()
				if err := os.WriteFile(name, []byte(text), 0640); err != nil {
					t.Fatal(err)
				}
			}
			write("host/a", "original")
			// The host umask can mask the group bit during creation.
			if err := os.Chmod("host/a", 0640); err != nil {
				t.Fatal(err)
			}
			write("hum", "launcher")
			old := func(v string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(v))) }
			changes := []upgradeChange{
				{path: "host/a", before: old("original"), data: []byte("updated")},
				{path: "native/check/new", data: []byte("added")},
				{path: "hum", before: old("launcher"), data: []byte("new launcher")},
			}
			want := map[string]string{"host/a": "original", "hum": "launcher"}
			switch race {
			case "changed":
				write("hum", "saved locally")
				want["hum"] = "saved locally"
			case "created":
				if err := os.MkdirAll("native/check", 0700); err != nil {
					t.Fatal(err)
				}
				write("native/check/new", "my file")
				want["native/check/new"] = "my file"
			case "linked":
				if err := os.Symlink("host", "native"); err != nil {
					t.Fatal(err)
				}
			case "none":
				want = map[string]string{"host/a": "updated", "hum": "new launcher", "native/check/new": "added"}
			}
			r, err := os.OpenRoot(".")
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			verify := func() error {
				if race == "late save" {
					write("host/.hum-upgrade/old-a", "still open")
					want["host/a"] = "still open"
				}
				return nil
			}
			if err := applyUpgrade(r, changes, verify); (err != nil) != (race != "none") {
				t.Fatalf("unexpected upgrade result: %v", err)
			}
			for path, value := range want {
				if b, err := os.ReadFile(path); err != nil || string(b) != value {
					t.Fatalf("%s: %q, %v", path, b, err)
				}
			}
			if info, err := os.Stat("host/a"); err != nil || info.Mode().Perm() != 0640 {
				t.Fatal("changed private file permissions")
			}
			for _, name := range []string{".hum-upgrade", "host/.hum-upgrade", "native/check/.hum-upgrade", "host/check"} {
				if _, err := os.Lstat(name); !os.IsNotExist(err) {
					t.Fatalf("unexpected path: %s", name)
				}
			}
			if race == "changed" {
				if _, err := os.Stat(filepath.Join("native", "check")); !os.IsNotExist(err) {
					t.Fatal("left an added directory after the rollback")
				}
			}
		})
	}
}
