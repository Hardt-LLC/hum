package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
)

func runBazel(cmd *exec.Cmd) error {
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stderr, os.Stderr
	return cmd.Run()
}

func localToolchain(rattle string) error {
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" || !filepath.IsAbs(rattle) {
		return errors.New("local builds require Linux x86-64, Bazel and HUM_LOCAL_RATTLE pointing to a trusted absolute Rattle checkout")
	}
	if st, err := os.Stat(filepath.Join(rattle, "build/rattle")); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return errors.New("missing executable at HUM_LOCAL_RATTLE/build/rattle")
	}
	if st, err := os.Stat(filepath.Join(rattle, "build/checked")); err != nil || !st.IsDir() {
		return errors.New("missing HUM_LOCAL_RATTLE/build/checked")
	}
	return nonemptyInputs(filepath.Join(rattle, "MODULE.bazel"))
}

func nonemptyInputs(names ...string) error {
	for _, f := range names {
		if st, err := os.Stat(f); err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			return fmt.Errorf("expected nonempty build input: %s", f)
		}
	}
	return nil
}

func unmanagedProject() error {
	for _, f := range []string{"hum-packages.lock", "hum_packages"} {
		if _, err := os.Lstat(f); !errors.Is(err, fs.ErrNotExist) {
			if err != nil {
				return err
			}
			return errors.New("managed dependencies require verification with the existing project launcher")
		}
	}
	return nil
}

var buildNotice sync.Once // dev rebuilds after edits in the same process.

// Dev owns the command lifecycle and checks its source revision just before
// publication. Pack consumes the same checked candidate, not a previous build.
func checkedBuild(check bool, run func(*exec.Cmd) error, publish func(string) error) error {
	rattle := os.Getenv("HUM_LOCAL_RATTLE")
	if err := localToolchain(rattle); err != nil {
		return err
	}
	if err := nonemptyInputs("MODULE.bazel", "app/BUILD.bazel"); err != nil {
		return err
	}
	if err := unmanagedProject(); err != nil {
		return err
	}
	stage, err := os.MkdirTemp("", "hum-bazel-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	stage, err = filepath.Abs(stage)
	if err != nil {
		return err
	}
	op := "build"
	if check {
		op = "test"
	}
	// Keep startup flags identical to host/bazel.sh so both launchers can
	// share a single local workspace server across edits.
	args := []string{"--host_jvm_args=-Xmx900m", "--host_jvm_args=-XX:ActiveProcessorCount=4"}
	if os.Getenv("HUM_BAZEL_SERVER") == "1" {
		args = append(args, "--max_idle_secs=60", "--shutdown_on_low_sys_mem")
	} else {
		args = append(args, "--batch", "--host_jvm_args=-XX:CICompilerCount=2", "--host_jvm_args=-XX:+UseSerialGC")
	}
	args = append(args, op, "--lockfile_mode=off", "--symlink_prefix="+filepath.Join(stage, "hum-"), "--override_module=rattle="+rattle, "//app")
	if cache := os.Getenv("HUM_BAZEL_ACTION_CACHE"); cache != "" {
		if !filepath.IsAbs(cache) {
			return errors.New("HUM_BAZEL_ACTION_CACHE must be an absolute directory for local builds")
		}
		// A cache hit normally materializes the app but not its intermediate verdict.
		args = append(args, "--disk_cache="+cache, "--remote_download_regex=.*[.]verdict$", "--cache_test_results=no")
	}
	if check {
		args = append(args, "//lib/hum:hum_test")
	}
	buildNotice.Do(func() { fmt.Fprintln(os.Stderr, nativeBuildBoundary) })
	cmd := exec.Command("bazel", args...)
	if err := run(cmd); err != nil {
		return fmt.Errorf("bazel %s: %w", op, err)
	}
	return publish(filepath.Join(stage, "hum-bin/app/app"))
}

func publishApp(source string) error {
	return publishCurrentApp(source, "", nil)
}

func openCheckedApp(source string) (*os.File, int64, error) {
	if st, err := os.Stat(source + ".verdict"); err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
		return nil, 0, errors.New("missing or empty Rattle verdict; previous executable was not changed")
	}
	// The private Bazel symlink prefix intentionally references the output base.
	f, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 || st.Size() == 0 {
		f.Close()
		return nil, 0, errors.New("expected a nonempty executable from Bazel")
	}
	return f, st.Size(), nil
}

func publishCurrentApp(source, pin string, beforePublish func() error) (err error) {
	f, size, err := openCheckedApp(source)
	if err != nil {
		return err
	}
	defer f.Close()
	r, err := os.OpenRoot(".")
	if err != nil {
		return err
	}
	for _, dir := range []string{".hum", "bin", "app"} {
		next, err := childDir(r, dir, true)
		r.Close()
		if err != nil {
			return err
		}
		r = next
	}
	defer r.Close()
	if old, err := r.Lstat("app"); err == nil && !old.Mode().IsRegular() {
		return errors.New("refusing to replace a non-regular executable")
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	name := ".app-" + rand.Text()
	out, err := r.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(name)
	n, err := io.Copy(out, f)
	if err == nil && n != size {
		err = errors.New("build output changed while copying")
	}
	if err == nil {
		err = out.Chmod(0755)
	}
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	// Link the candidate, never the shared published name. A simultaneous
	// hum build may replace app immediately after our rename.
	if pin != "" {
		if err := r.Link(name, pin); err != nil {
			return err
		}
		defer func() {
			if err != nil {
				err = errors.Join(err, r.Remove(pin))
			}
		}()
	}
	if beforePublish != nil {
		if err := beforePublish(); err != nil {
			return err
		}
	}
	return r.Rename(name, "app")
}
