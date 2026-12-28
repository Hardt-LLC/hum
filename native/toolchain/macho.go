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
(allow file-read-metadata (path-ancestors (param "KIT")) (path-ancestors (param "TOOLS")) (path-ancestors (param "BUILD")))
(allow file-read* (subpath (param "KIT")) (subpath (param "TOOLS")) (subpath (param "BUILD")))
(allow file-write* (subpath (param "OUT")))`

// The port reports unsupported instructions on stderr even on a zero exit.
// Reject any diagnostic without reflecting app-controlled text or paths.
type toolDiagnostic bool

func (d *toolDiagnostic) Write(p []byte) (int, error) {
	*d = true
	return len(p), nil
}

func backendStep(ctx context.Context, kit, tools, build, tool, output string, args ...string) error {
	out := filepath.Dir(output)
	if err := os.Mkdir(out, 0700); err != nil {
		return err
	}
	bin := filepath.Join(tools, tool)
	flags := []string{"-D", "BIN=" + bin, "-D", "KIT=" + kit, "-D", "TOOLS=" + tools,
		"-D", "BUILD=" + build, "-D", "OUT=" + out, "-p", backendPolicy, bin}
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
	st, err := os.Lstat(output)
	if err != nil || !st.Mode().IsRegular() || st.Size() == 0 || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
		return fmt.Errorf("invalid Mac ARM64 %s output", tool)
	}
	return os.Chmod(output, 0400)
}

func emitMacApp(ctx context.Context, kit, tools, work string, verdict []string) (*os.File, int64, error) {
	fmt.Fprintln(os.Stderr, "Generating experimental macOS ARM64 code. Rattle checks the input; the ARM64 backend is not formally verified.")
	build := filepath.Join(work, proof.AppOut)
	ir := filepath.Join(build, "ir/app.ll")
	obj := filepath.Join(build, "obj/app.o")
	app := filepath.Join(build, "mac/app")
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
	if err := backendStep(ctx, kit, tools, build, "rattle-arm64", ir, args...); err != nil {
		return nil, 0, err
	}
	if err := backendStep(ctx, kit, tools, build, "llc", obj, "-O0", "-filetype=obj", "-relocation-model=pic", "-o", obj, ir); err != nil {
		return nil, 0, err
	}
	if err := backendStep(ctx, kit, tools, build, "rust-lld", app, "-flavor", "darwin", "-arch", "arm64",
		"-platform_version", "macos", "14.4", "14.4", "-Z", "-adhoc_codesign", "-dead_strip", "-pie", "-o", app,
		obj, filepath.Join(tools, "runtime.o"), filepath.Join(tools, "libSystem.tbd")); err != nil {
		return nil, 0, err
	}
	return openMacApp(app)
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
