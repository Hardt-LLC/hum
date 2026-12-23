package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

// Do not run project code, open credentials or print arbitrary environment
// values, filenames or subprocess diagnostics in a shareable preflight.
func doctor(out io.Writer) error {
	failed := false
	var writeErr error
	check := func(ok bool, label, remedy string) {
		if !ok {
			failed = true
		}
		if writeErr == nil {
			if ok {
				_, writeErr = fmt.Fprintln(out, "OK:", label)
			} else {
				_, writeErr = fmt.Fprintf(out, "FAIL: %s — %s\n", label, remedy)
			}
		}
	}
	check(nonemptyInputs("MODULE.bazel", "app/BUILD.bazel", "app/src/main.rt", "lib/hum/BUILD.bazel") == nil,
		"native project inputs", "run inside the generated project root; restore missing project sources")
	check(unmanagedProject() == nil, "local dependencies", "use the project launcher to verify managed packages")
	_, err := exec.LookPath("bazel")
	check(err == nil, "Bazel", "install the project's pinned Bazel on PATH")
	rattle := os.Getenv("HUM_LOCAL_RATTLE")
	check(localToolchain(rattle) == nil, "local Rattle toolchain", "on Linux x86-64, set HUM_LOCAL_RATTLE to the trusted absolute checkout with build/rattle and build/checked")
	check(filepath.IsAbs(rattle) && nonemptyInputs("LICENSE", filepath.Join(rattle, "../LICENSE"), filepath.Join(rattle, "../NOTICE"), filepath.Join(rattle, "build/notices/README.md")) == nil,
		"deployment licenses", "restore the project LICENSE and the pinned Rattle source and bootstrap notices before packing")
	for _, key := range []string{"HUM_NATIVE_KEYS", "HUM_NATIVE_SQLITE"} {
		if name, set := os.LookupEnv(key); set {
			dir := key == "HUM_NATIVE_SQLITE"
			remedy := "use an absolute, private 0400 or 0600 regular key file, or unset the variable"
			if dir {
				remedy = "use an absolute, caller-owned 0700 directory, or unset the variable"
			}
			check(privatePath(name, dir) == nil, key+" path", remedy)
		}
	}
	if writeErr != nil {
		return writeErr
	}
	if failed {
		return errors.New("development preflight failed; correct the checks above and rerun hum doctor")
	}
	return nil
}
