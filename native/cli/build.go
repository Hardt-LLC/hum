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
	"syscall"
)

func build(check bool) error {
	return checkedBuild(check, func(cmd *exec.Cmd) error {
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stderr, os.Stderr
		return cmd.Run()
	}, publishApp)
}

// Reuse exactly the CLI's toolchain, target selection and verdict checks. Dev
// owns the command lifecycle and checks its source revision just before rename.
func checkedBuild(check bool, run func(*exec.Cmd) error, publish func(string) error) error {
	rattle := os.Getenv("HUM_LOCAL_RATTLE")
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" || !filepath.IsAbs(rattle) {
		return errors.New("local builds require Linux x86-64, Bazel and HUM_LOCAL_RATTLE pointing to a trusted absolute Rattle checkout")
	}
	if st, err := os.Stat(filepath.Join(rattle, "build/rattle")); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return errors.New("missing executable at HUM_LOCAL_RATTLE/build/rattle")
	}
	if st, err := os.Stat(filepath.Join(rattle, "build/checked")); err != nil || !st.IsDir() {
		return errors.New("missing HUM_LOCAL_RATTLE/build/checked")
	}
	for _, f := range []string{filepath.Join(rattle, "MODULE.bazel"), "MODULE.bazel", "app/BUILD.bazel"} {
		if st, err := os.Stat(f); err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			return fmt.Errorf("expected nonempty build input: %s", f)
		}
	}
	for _, f := range []string{"hum-packages.lock", "hum_packages"} {
		if _, err := os.Lstat(f); !errors.Is(err, fs.ErrNotExist) {
			if err != nil {
				return err
			}
			return errors.New("managed dependencies require verification with the existing project launcher")
		}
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
	args := []string{"--batch", "--host_jvm_args=-Xmx900m", "--host_jvm_args=-XX:ActiveProcessorCount=4", op, "--lockfile_mode=off", "--symlink_prefix=" + filepath.Join(stage, "hum-"), "--override_module=rattle=" + rattle, "//app"}
	if check {
		args = append(args, "//lib/hum:hum_test")
	}
	cmd := exec.Command("bazel", args...)
	if err := run(cmd); err != nil {
		return fmt.Errorf("bazel %s: %w", op, err)
	}
	return publish(filepath.Join(stage, "hum-bin/app/app"))
}

func publishApp(source string) error {
	return publishCurrentApp(source, "", nil)
}

func publishCurrentApp(source, pin string, beforePublish func() error) (err error) {
	if st, err := os.Stat(source + ".verdict"); err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
		return errors.New("missing or empty Rattle verdict; previous executable was not changed")
	}
	// The private Bazel symlink prefix intentionally references the output base.
	f, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 || st.Size() == 0 {
		return errors.New("expected a nonempty executable from Bazel")
	}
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
	if err == nil && n != st.Size() {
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
