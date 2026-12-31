package toolchain

import (
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// Only explicit installation contacts the network. The signed hypervisor and
// the Linux kernel are fetched from their publishers, not redistributed by Hum.
const (
	vmRunner    = "vfkit"
	linuxRunner = "/usr/bin/qemu-system-x86_64"
	kitFile     = "hum-rattle-3237c1496.tar.gz"
	vmDirectory = "vm-" + kitRelease + "-" + runtime.GOOS + "-" + runtime.GOARCH
)

type vmAsset struct {
	name, url string
	size      int64
	sum       string
}

var vfkit = vmAsset{vmRunner, "https://github.com/crc-org/vfkit/releases/download/v0.6.4/vfkit", 66431936, "0ed83fc8ca7aa708598835480dba1362406aa7cd1dab3b27464eb76327d9652d"}
var compilerArchive = vmAsset{kitFile, "https://github.com/Hardt-LLC/hum/releases/download/" + kitRelease + "/" + kitFile, kitBytes, kitDigest}

func kernel() (archive, image vmAsset) {
	const base = "https://github.com/kata-containers/kata-containers/releases/download/4.5.0/"
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		const a = "kata-static-substrate-4.5.0-arm64.tar.zst"
		return vmAsset{a, base + a, 38916567, "0d4f6e60f176226dc3419d0bfbf5670da596055a85f2009abaad424807f80ef6"},
			vmAsset{"vmlinux-6.18.62-216", "", 19472896, "dbe1ff1bbc30e2771676a16a88eb397ad3e9884cba7c5b1db2bd576dc449fe40"}
	}
	const a = "kata-static-substrate-4.5.0-amd64.tar.zst"
	return vmAsset{a, base + a, 42468453, "5d116fedc8091bcb2cddce9bb4f0f97735786b4144d227aa64b49cad52f09266"},
		vmAsset{"vmlinuz-6.18.62-216", "", 9720320, "618d628a759c0a2d2624858b428bf3198932d4d92cd418beebfa3897e04cb981"}
}

func verifyVMFile(r *os.Root, name string, size int64, sum string) error {
	if err := regular(r, name, name == vmRunner, size); err != nil {
		return err
	}
	f, err := r.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	s, err := f.Stat()
	if err != nil || !s.Mode().IsRegular() || !owned(s) || s.Mode().Perm()&0022 != 0 {
		return fmt.Errorf("unsafe VM file: %s", name)
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, size+1))
	if err != nil {
		return err
	}
	if n != size || fmt.Sprintf("%x", h.Sum(nil)) != sum {
		return fmt.Errorf("%w: %s", errIntegrity, name)
	}
	return nil
}

func (a vmAsset) fetch(r *os.Root, from string) error {
	var input io.ReadCloser
	if from != "" {
		f, err := os.OpenFile(filepath.Join(from, a.name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() || st.Size() != a.size {
			f.Close()
			return fmt.Errorf("%w: %s", errIntegrity, a.name)
		}
		input = f
	} else {
		c := http.Client{Timeout: 45 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 || req.URL.User != nil || req.URL.Scheme != "https" || req.URL.Host != "release-assets.githubusercontent.com" {
				return errors.New("unexpected VM download redirect")
			}
			return nil
		}}
		fmt.Fprintln(os.Stderr, "Downloading", a.name)
		res, err := c.Get(a.url)
		if err != nil {
			return fmt.Errorf("cannot download %s over HTTPS", a.name)
		}
		if res.StatusCode != http.StatusOK {
			res.Body.Close()
			return fmt.Errorf("%s: HTTP %d", a.name, res.StatusCode)
		}
		input = res.Body
	}
	defer input.Close()
	f, err := r.OpenFile(a.name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(input, a.size+1))
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if n != a.size || fmt.Sprintf("%x", h.Sum(nil)) != a.sum {
		return fmt.Errorf("%w: %s", errIntegrity, a.name)
	}
	return nil
}

type kernelExtractor func(io.Reader, string, int64, io.Writer) error

func installVMFiles(dir *os.Root, from string, extract kernelExtractor) error {
	if runtime.GOOS == "darwin" {
		if err := vfkit.fetch(dir, from); err != nil {
			return err
		}
		if err := dir.Chmod(vfkit.name, 0700); err != nil {
			return err
		}
	}
	archive, image := kernel()
	if err := archive.fetch(dir, from); err != nil {
		return err
	}
	// Only the exact verified tarball reaches the decoder. Never extract a root FS.
	src, err := dir.Open(archive.name)
	if err != nil {
		return err
	}
	defer src.Close()
	out, err := dir.OpenFile("kernel", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = extract(src, "./opt/kata/share/kata-containers/"+image.name, image.size, out)
	if err := errors.Join(err, out.Close()); err != nil {
		return fmt.Errorf("cannot read pinned VM kernel: %w", err)
	}
	if err := verifyVMFile(dir, "kernel", image.size, image.sum); err != nil {
		return err
	}
	if err := dir.Remove(archive.name); err != nil {
		return err
	}
	if err := compilerArchive.fetch(dir, from); err != nil {
		return err
	}
	file, err := dir.Open(kitFile)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := dir.Remove(kitFile); err != nil {
		return err
	}
	z, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer z.Close()
	out, err = dir.OpenFile("compiler.tar", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(z, diskBytes+1))
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	if n != diskBytes || fmt.Sprintf("%x", h.Sum(nil)) != diskDigest {
		return fmt.Errorf("%w: compiler disk", errIntegrity)
	}
	return nil
}

// The hypervisors reopen file paths. Starting at /, require every component
// to be fixed by root or this user, including the parent of the private stage.
func stableVMDir(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.Contains(path, ",") {
		return errors.New("VM directories must be clean absolute paths without commas")
	}
	dir := "/"
	for part := range strings.SplitSeq(path[1:], "/") {
		dir = filepath.Join(dir, part)
		s, err := os.Lstat(dir)
		if err != nil {
			return err
		}
		if !s.IsDir() || (!owned(s) && s.Sys().(*syscall.Stat_t).Uid != 0) ||
			s.Mode().Perm()&0022 != 0 && s.Mode()&os.ModeSticky == 0 {
			return fmt.Errorf("unsafe VM directory or linked ancestor: %s", dir)
		}
	}
	return nil
}

func previewSlotPresent(slot string) bool {
	home := os.Getenv("HOME")
	if home == "" {
		return false
	}
	_, err := os.Lstat(filepath.Join(home, ".local/share/hum", slot))
	return !errors.Is(err, fs.ErrNotExist)
}

// PreviewMode returns the installed preview target or, if none is present,
// the flag to suggest for installation. Presence is only a selection hint:
// CompileMac and CompileVM still verify the chosen kit before any cache hit.
// A broken link or an unreadable slot must not trigger a different builder.
func PreviewMode() (mode string, installed bool) {
	recommended := "--vm"
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		recommended = "--mac-native"
		if previewSlotPresent(macBackend.directory) {
			return "--mac-native", true
		}
		// Older installations select the target, never their compiler or proofs.
		for _, slot := range [...]string{
			macCompiler.directory,
			"mac-v0.1.0-alpha.60-darwin-arm64",
			"mac-v0.1.0-alpha.54-darwin-arm64",
			"mac-v0.1.0-alpha.37-darwin-arm64",
		} {
			if previewSlotPresent(slot) {
				return "--mac", true
			}
		}
	}
	if previewSlotPresent(vmDirectory) {
		return "--vm", true
	}
	return recommended, false
}

var errVMRunner = errors.New("Linux VM mode requires /usr/bin/qemu-system-x86_64; for Linux/amd64 prefer hum toolchain install without --vm")

// PreviewStatus uses the build's read-only kit verification. Return only
// shareable diagnostics: an error can contain a username or private path.
func PreviewStatus(mode string) (code, message string) {
	if mode != "--vm" && (runtime.GOOS != "darwin" || runtime.GOARCH != "arm64") {
		return "unsupported_platform", "The requested Mac compiler requires Apple Silicon."
	}
	if os.Geteuid() == 0 {
		return "unprivileged_user_required", "Run Hum as a regular user, not root."
	}
	if os.Getenv("HOME") == "" {
		return "home_unavailable", "Set HOME to your private home directory."
	}

	var err error
	slot := vmDirectory
	if mode == "--vm" {
		_, err = vmPath()
	} else {
		var compiler string
		compiler, _, err = macPaths(mode, false, "")
		slot = macCompiler.directory
		if mode == "--mac-native" && compiler != "" {
			slot = macBackend.directory
		}
	}
	switch {
	case err == nil:
		return "ready", "Verified the compiler files. App code and permissions have not been tested."
	case errors.Is(err, errVMRunner):
		return "vm_runner_missing", "Linux VM mode requires the system QEMU x86-64 executable. Ask the owner before installing it."
	case errors.Is(err, errMacSandbox):
		return "sandbox_unavailable", "The macOS sandbox is required. Do not switch builders automatically."
	case errors.Is(err, fs.ErrNotExist) && !previewSlotPresent(slot):
		return "compiler_missing", "Ask before downloading the missing compiler. Rerun the diagnosis after installation."
	default:
		return "compiler_unverified", "Check home and kit permissions and verify the installation privately. Do not overwrite it or switch builders."
	}
}

func vmBase(create bool) (*os.Root, error) {
	if os.Geteuid() == 0 {
		return nil, errors.New("run the VM toolchain as an unprivileged user")
	}
	if runtime.GOOS == "linux" {
		if st, err := os.Stat(linuxRunner); err != nil || !st.Mode().IsRegular() || st.Mode()&0111 == 0 {
			return nil, errVMRunner
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	if err := stableVMDir(home); err != nil {
		return nil, err
	}
	return parent(create)
}

func vmPath() (string, error) {
	p, err := vmBase(false)
	if err != nil {
		return "", err
	}
	defer p.Close()
	r, err := openDir(p, vmDirectory, true)
	if err != nil {
		return "", err
	}
	defer r.Close()
	if runtime.GOOS == "darwin" {
		if err := verifyVMFile(r, vfkit.name, vfkit.size, vfkit.sum); err != nil {
			return "", err
		}
	}
	_, image := kernel()
	if err := verifyVMFile(r, "kernel", image.size, image.sum); err != nil {
		return "", err
	}
	if err := verifyVMFile(r, "compiler.tar", diskBytes, diskDigest); err != nil {
		return "", err
	}
	return r.Name(), nil
}

// PrepareVM installs separately from the existing Linux sandbox.
func PrepareVM(install bool, from string, extract kernelExtractor) error {
	p, err := vmBase(install)
	if err != nil {
		return fmt.Errorf("VM toolchain unavailable: %w", err)
	}
	defer p.Close()
	if _, err := p.Lstat(vmDirectory); install && errors.Is(err, fs.ErrNotExist) {
		stage, err := os.MkdirTemp(p.Name(), ".install-vm-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(stage)
		r, err := openDir(p, filepath.Base(stage), true)
		if err != nil {
			return err
		}
		defer r.Close()
		if err := installVMFiles(r, from, extract); err != nil {
			return err
		}
		if err := p.Rename(filepath.Base(stage), vmDirectory); err != nil {
			return err
		}
	} else if errors.Is(err, fs.ErrNotExist) {
		return errors.New("no VM compiler installed; run hum toolchain install --vm")
	} else if _, err := vmPath(); err != nil {
		return fmt.Errorf("cannot verify VM compiler; move %s aside before reinstalling with hum toolchain install --vm: %w", filepath.Join(p.Name(), vmDirectory), err)
	}
	fmt.Println("Verified local VM tools:", filepath.Join(p.Name(), vmDirectory))
	fmt.Println("Run hum dev in a counter or Triage project. Use hum dev --vm to select the VM explicitly.")
	return nil
}
