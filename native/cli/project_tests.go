package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func testProject(source string) error {
	cwd, err := physicalCWD()
	if err != nil {
		return err
	}
	// Keep this invocation's verified inode even if another build publishes
	// during a script. Preserve the launcher's ordinary installed app as well.
	pin := ".test-" + rand.Text()
	app := filepath.Join(cwd, ".hum/bin/app", pin)
	if err := publishCurrentApp(source, pin, func() error { return probeNative(app, "router") }); err != nil {
		return err
	}
	defer os.Remove(app)
	return runProjectScripts(app)
}

func runProjectScripts(app string) error {
	r, err := os.OpenRoot(".")
	if err != nil {
		return err
	}
	defer r.Close()
	tests, err := childDir(r, "tests", false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer tests.Close()
	entries, err := fs.ReadDir(tests.FS(), ".")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".test.sh") {
			continue
		}
		f, err := regular(tests, name)
		if err != nil {
			return err
		}
		// Read from the checked descriptor, without reopening a pathname that
		// may have been replaced with a symlink. $0 is the project-relative
		// script path, cwd is the project root and stdin remains available.
		path := filepath.Join("tests", name)
		cmd := exec.Command("bash", "-c", "source /dev/fd/3", path)
		cmd.ExtraFiles = []*os.File{f}
		cmd.Env = append(os.Environ(), "HUM_TEST_APP="+app)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		err = cmd.Run()
		f.Close()
		if err != nil {
			return fmt.Errorf("project test %q: %w", path, err)
		}
	}
	return nil
}
