package toolchain

import (
	"errors"
	"io/fs"
	"os"
	"testing"
)

func TestPublicationDoesNotReplaceEmptyDirectory(t *testing.T) {
	r := privateRoot(t)
	for _, name := range []string{"staging", installName} {
		if err := r.Mkdir(name, 0700); err != nil {
			t.Fatal(err)
		}
	}
	before, err := r.Stat(installName)
	if err != nil {
		t.Fatal(err)
	}
	if err := publish(r, "staging", installName); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("expected existing directory: %v", err)
	}
	after, err := r.Stat(installName)
	if err != nil || !os.SameFile(before, after) {
		t.Fatal("raced destination replaced", err)
	}
	if err := install(r); err == nil {
		t.Fatal("adopted unowned directory")
	}
}
