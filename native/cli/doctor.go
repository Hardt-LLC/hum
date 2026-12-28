package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	"hum/packages"
)

const nativeBuildBoundary = "Build mode: local Linux only. Build code runs as your account, with access to your files and network.\n" +
	"Use a fresh project folder without secrets. Trust the code and anyone who can write to your build caches.\n" +
	"For the default Docker builder, unset HUM_LOCAL_RATTLE and use the generated project launcher (./hum)."

// Do not run project code, open credentials or print arbitrary environment
// values, filenames or subprocess diagnostics in a shareable preflight.
func doctor(out io.Writer, machine bool) error {
	var writeErr error
	if !machine {
		_, writeErr = fmt.Fprintln(out, nativeBuildBoundary)
	}
	code, message := "ready", "Local Linux prerequisites passed. Build code runs as your account."
	check := func(ok bool, id, label, remedy string) {
		if !ok && code == "ready" {
			code, message = id, label+": "+remedy
		}
		if machine {
			return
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
		"project_inputs", "native project inputs", "run inside the generated project root; restore missing project sources")
	check(packages.Verify() == nil, "packages_invalid", "local dependencies", "run hum package status and review changed inputs before restoring")
	_, err := exec.LookPath("bazel")
	check(err == nil, "bazel_unavailable", "Bazel", "install the project's pinned Bazel on PATH")
	rattle := os.Getenv("HUM_LOCAL_RATTLE")
	check(localToolchain(rattle) == nil, "local_unavailable", "local Rattle toolchain", "on Linux x86-64, set HUM_LOCAL_RATTLE to the trusted absolute checkout with build/rattle and build/checked")
	check(filepath.IsAbs(rattle) && nonemptyInputs("LICENSE", filepath.Join(rattle, "../LICENSE"), filepath.Join(rattle, "../NOTICE"), filepath.Join(rattle, "build/notices/README.md")) == nil,
		"licenses_missing", "deployment licenses", "restore the project LICENSE and the pinned Rattle source and bootstrap notices before packing")
	for _, key := range []string{"HUM_NATIVE_KEYS", "HUM_NATIVE_SQLITE"} {
		if name, set := os.LookupEnv(key); set {
			dir := key == "HUM_NATIVE_SQLITE"
			remedy := "use an absolute, private 0400 or 0600 regular key file, or unset the variable"
			if dir {
				remedy = "use an absolute, caller-owned 0700 directory, or unset the variable"
			}
			check(privatePath(name, dir) == nil, "private_path", key+" path", remedy)
		}
	}
	if writeErr != nil {
		return writeErr
	}
	if machine {
		return writeDiagnosis(out, "local", code, message)
	}
	if code != "ready" {
		return errors.New("development preflight failed; correct the checks above and rerun hum doctor")
	}
	return nil
}
