package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"hum/toolchain"
)

const ready = ".hum-ready"

// Only the CLI's own starter may take part in online dependency resolution.
// A subsequent application build only sees the offline, read-only result.
func setup(args []string) error {
	if len(args) == 1 && args[0] == "install" && runtime.GOOS == "linux" && runtime.GOARCH == "amd64" {
		if os.Geteuid() == 0 {
			return errors.New("install as an unprivileged user")
		}
		if b, err := os.Stat("/usr/bin/bwrap"); err != nil || !b.Mode().IsRegular() || b.Mode()&os.ModeSetuid != 0 || b.Mode().Perm()&0111 == 0 {
			return errors.New("install non-setuid bubblewrap with unprivileged user namespaces before downloading Rattle")
		}
		// The launcher's outer user namespace scopes the worker process limit.
		// Test both mappings before downloading anything or changing build mode.
		if err := exec.Command("/usr/bin/unshare", "--map-current-user", "/usr/bin/bwrap", "--unshare-user", "--disable-userns", "--unshare-net", "--ro-bind", "/", "/", "--", "/usr/bin/true").Run(); err != nil {
			return errors.New("cannot start nested unprivileged namespaces with unshare and bubblewrap; use Docker instead")
		}
	}
	if err := toolchain.Run(args); err != nil {
		return err
	}
	root, err := toolchain.OpenInstall()
	if err != nil {
		return err
	}
	defer root.Close()
	// Kernel-owned lock: an interrupted download or compiler process cannot
	// strand a sentinel that prevents the next install from repairing it.
	if args[0] == "install" {
		lock, err := root.OpenFile(".setup.lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			return err
		}
		defer lock.Close()
		if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			return fmt.Errorf("cannot reserve toolchain setup: %w", err)
		}
	}
	if b, err := root.ReadFile(ready); err == nil && string(b) == version+"\n" {
		for _, path := range []string{"vendor/MODULE.bazel.lock", "bin/hum-sqlite"} {
			f, err := regular(root, path)
			if err != nil {
				return err
			}
			f.Close()
		}
		fmt.Println("Offline build inputs are ready. Run hum doctor to check sandbox support.")
		return nil
	}
	if args[0] == "status" {
		return errors.New("run hum toolchain install to prepare offline dependencies for this CLI version")
	}
	stage, err := os.MkdirTemp(root.Name(), ".prepare-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	seed, err := bundle.Open("bundle/hum-native-triage.tar.gz")
	if err != nil {
		return err
	}
	defer seed.Close()
	project := filepath.Join(stage, "seed")
	if err := createProject(project, false, seed, io.Discard); err != nil {
		return err
	}
	env := []string{"HOME=" + stage, "PATH=/usr/bin:/bin", "LC_ALL=C", "USER=builder"}
	goBin, err := exec.LookPath("go")
	if err != nil || !filepath.IsAbs(goBin) {
		return errors.New("install Go 1.25+ and build-essential to build the native SQLite helper")
	}
	fmt.Fprintln(os.Stderr, "Resolving the embedded starter's Bazel dependencies…")
	vendor := filepath.Join(stage, "vendor")
	cmd := exec.Command(filepath.Join(root.Name(), "bin/bazel"), "--ignore_all_rc_files", "--batch", "--host_jvm_args=-Xmx900m", "vendor",
		"--lockfile_mode=update", "--define=checked=take", "--override_module=rattle="+filepath.Join(root.Name(), "rattle/rattle"),
		"--vendor_dir="+vendor, "--repository_cache="+filepath.Join(vendor, "_downloads"),
		"--repo_contents_cache="+filepath.Join(stage, "contents"), "//app", "//lib/hum:hum_test")
	cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stderr = project, env, os.Stderr, os.Stderr
	if err := cmd.Run(); err != nil {
		return err
	}
	if err := os.Rename(filepath.Join(project, "MODULE.bazel.lock"), filepath.Join(vendor, "MODULE.bazel.lock")); err != nil {
		return err
	}
	if st, err := os.Lstat(filepath.Join(vendor, "_registries")); err != nil || !st.IsDir() {
		return errors.New("Bazel did not produce an offline registry")
	}
	sql := filepath.Join(project, "deploy/sqlite")
	if err := sqliteSource(sql); err != nil {
		return err
	}
	cmd = exec.Command(goBin, "build", "-trimpath", "-buildvcs=false", "-mod=readonly", "-tags", "bundled", "-ldflags", `-s -w -linkmode external -extldflags "-static"`, "-o", filepath.Join(stage, "hum-sqlite"), "./cmd")
	cmd.Env = append(env, "GOENV=off", "GOWORK=off", "GOTOOLCHAIN=local", "GOPROXY=off", "CGO_ENABLED=1")
	cmd.Dir, cmd.Stdout, cmd.Stderr = sql, os.Stderr, os.Stderr
	if err := cmd.Run(); err != nil {
		return err
	}
	next := filepath.Base(stage) + "/ready"
	if err := root.WriteFile(next, []byte(version+"\n"), 0600); err != nil {
		return err
	}
	if err := root.Remove(ready); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	// Never remove a previous vendor tree while constructing its replacement.
	if err := root.Rename("vendor", filepath.Base(stage)+"/previous"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := root.Rename(filepath.Base(stage)+"/vendor", "vendor"); err != nil {
		return err
	}
	if err := root.Rename(filepath.Base(stage)+"/hum-sqlite", "bin/hum-sqlite"); err != nil {
		return err
	}
	if err := root.Rename(next, ready); err != nil {
		return err
	}
	fmt.Println("Prepared the offline compiler and SQLite driver. Run hum doctor before your first build.")
	return nil
}

// Use the very same source pin as the isolated Docker build. The Dockerfile
// here comes from the binary, not the caller's project or a remote manifest.
func sqliteSource(dir string) error {
	file, err := os.ReadFile(filepath.Join(dir, "Dockerfile"))
	if err != nil {
		return err
	}
	_, line, ok := strings.Cut(string(file), "\nADD --checksum=sha256:")
	line, _, _ = strings.Cut(line, "\n")
	p := strings.Fields(line)
	if !ok || len(p) != 3 || !strings.HasPrefix(p[1], "https://www.sqlite.org/") {
		return errors.New("missing SQLite source pin")
	}
	client := &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Get(p[1])
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("SQLite download: HTTP %d", res.StatusCode)
	}
	source, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(source)) != p[0] {
		return errors.New("SQLite download checksum mismatch")
	}
	z, err := gzip.NewReader(bytes.NewReader(source))
	if err != nil {
		return err
	}
	defer z.Close()
	reader := tar.NewReader(z)
	need := map[string]bool{"sqlite3.c": true, "sqlite3.h": true}
	for len(need) > 0 {
		h, err := reader.Next()
		if err != nil {
			return err
		}
		name := filepath.Base(h.Name)
		if !need[name] || h.Typeflag != tar.TypeReg {
			continue
		}
		out, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, reader)
		if err := errors.Join(err, out.Close()); err != nil {
			return err
		}
		delete(need, name)
	}
	return nil
}
