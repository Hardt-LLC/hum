package toolchain

import (
	"context"
	"debug/macho"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"syscall"

	"hum/toolchain/internal/proof"
)

const backendFile = "hum-rattle-3237c1496-macho-arm64.tar.gz"

var macBackend = macKit{
	directory: "macho-" + backendRelease + "-darwin-arm64",
	tree:      backendTreeDigest,
	archive:   vmAsset{backendFile, downloads + backendRelease + "/" + backendFile, backendBytes, backendDigest},
	mode: func(name string, dir bool) fs.FileMode {
		if dir {
			if name == "licenses" {
				return 0700
			}
			return 0
		}
		switch name {
		case "rattle-arm64", "llc", "rust-lld":
			return 0700
		case "runtime.o", "libSystem.tbd", "licenses/LICENSE", "licenses/NOTICE", "licenses/LLVM.txt", "licenses/Rust.html", "licenses/Hum.txt":
			return 0600
		}
		return 0
	},
}

// One private output directory per invocation: LLVM may use temporary files
// and rename, but cannot write earlier products or run the resulting app.
const backendPolicy = macToolPolicy + `
(allow file-read-metadata (path-ancestors (param "KIT")) (path-ancestors (param "TOOLS")) (path-ancestors (param "INPUT")) (path-ancestors (param "OUT")))
(allow file-read* (subpath (param "KIT")) (subpath (param "TOOLS")) (subpath (param "INPUT")) (subpath (param "OUT")))
(allow file-write* (subpath (param "OUT")))`

// The port reports unsupported instructions on stderr even on a zero exit.
// Reject any diagnostic without reflecting app-controlled text or paths.
type toolDiagnostic bool

func (d *toolDiagnostic) Write(p []byte) (int, error) {
	*d = true
	return len(p), nil
}

func backendRun(ctx context.Context, kit, tools, input, tool, out string, args ...string) error {
	if err := os.Mkdir(out, 0700); err != nil {
		return err
	}
	bin := filepath.Join(tools, tool)
	flags := []string{"-D", "BIN=" + bin, "-D", "KIT=" + kit, "-D", "TOOLS=" + tools,
		"-D", "INPUT=" + input, "-D", "OUT=" + out, "-p", backendPolicy, bin}
	cmd := sandboxTool(ctx, out, append(flags, args...))
	var warning toolDiagnostic
	cmd.Stdout, cmd.Stderr = &warning, &warning
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("Mac ARM64 %s failed (%v); no executable published", tool, err)
	}
	if warning {
		return fmt.Errorf("Mac ARM64 %s reported unsupported code or a warning; no executable published", tool)
	}
	return nil
}

func backendStep(ctx context.Context, kit, tools, input, tool, output string, args ...string) error {
	if err := backendRun(ctx, kit, tools, input, tool, filepath.Dir(output), args...); err != nil {
		return err
	}
	return sealOutput(tool, output)
}

func sealOutput(tool, output string) error {
	st, err := os.Lstat(output)
	if err != nil || !st.Mode().IsRegular() || st.Size() == 0 || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
		return fmt.Errorf("invalid Mac ARM64 %s output", tool)
	}
	return os.Chmod(output, 0400)
}

type macObjects struct {
	paths   []string
	pending []pendingObject
	reused  int
	invalid bool
}

func (m *macObjects) prepare(ctx context.Context, kit, tools, work string, verdict []string, cache *buildCache) error {
	build := filepath.Join(work, proof.AppOut)
	ir := filepath.Join(build, "ir")
	// Feed only the bodies from the validated verdict invocation, in order.
	// Do not invoke rattlec: it would parse the sources again without proofs.
	args := []string{"ir", "app", ir}
	for i, arg := range verdict {
		if arg == "--bodies" {
			base := kit
			if verdict[i+1] == proof.AppOut+"/app.rtb" {
				base = work
			}
			args = append(args, filepath.Join(base, verdict[i+1]))
		}
	}
	// An output directory selects the port's split-module translation.
	if err := backendRun(ctx, kit, tools, filepath.Join(build, "app.rtb"), "rattle-arm64", ir, args...); err != nil {
		return err
	}
	return m.compileModules(ctx, kit, tools, ir, filepath.Join(build, "obj"), cache)
}

func (m *macObjects) link(ctx context.Context, kit, tools, build string, cache *buildCache) (*os.File, int64, error) {
	fmt.Fprintln(os.Stderr, "Linking experimental macOS ARM64 code. Rattle checks the input; the ARM64 backend is not formally verified.")
	if m.invalid {
		fmt.Fprintln(os.Stderr, "Ignored an invalid cached ARM64 object; recompiled the module.")
	}
	if m.reused > 0 {
		fmt.Fprintf(os.Stderr, "Reused ARM64 objects for %d of %d modules.\n", m.reused, len(m.paths))
	}
	obj := filepath.Join(build, "obj")
	app := filepath.Join(build, "mac/app")
	link := []string{"-flavor", "darwin", "-arch", "arm64", "-platform_version", "macos", "14.4", "14.4",
		"-Z", "-adhoc_codesign", "-dead_strip", "-pie", "-o", app}
	link = append(link, m.paths...)
	link = append(link, filepath.Join(tools, "runtime.o"), filepath.Join(tools, "libSystem.tbd"))
	if err := backendStep(ctx, kit, tools, obj, "rust-lld", app, link...); err != nil {
		return nil, 0, err
	}
	f, size, err := openMacApp(app)
	if err == nil && ctx.Err() == nil {
		for _, object := range m.pending {
			if err := object.save(cache); err != nil {
				fmt.Fprintln(os.Stderr, "Could not cache ARM64 objects; using the new build directly.")
				break
			}
		}
	}
	return f, size, err
}

// Only the linker's fresh private output can become a native preview worker.
func openMacApp(path string) (*os.File, int64, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > resultSize {
		f.Close()
		return nil, 0, errors.New("invalid Mac executable size or type")
	}
	image, err := macho.NewFile(f)
	if err != nil || image.Magic != macho.Magic64 || image.Cpu != macho.CpuArm64 || image.Type != macho.TypeExec {
		f.Close()
		return nil, 0, errors.New("expected a macOS ARM64 Mach-O executable")
	}
	libs, err := image.ImportedLibraries()
	if err != nil || !slices.Equal(libs, []string{"/usr/lib/libSystem.B.dylib"}) {
		f.Close()
		return nil, 0, errors.New("unexpected Mac runtime dependency")
	}
	if err := f.Chmod(0500); err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}
