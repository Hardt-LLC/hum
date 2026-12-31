package toolchain

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"debug/elf"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	"hum/toolchain/internal/proof"
)

const (
	macSandbox = "/usr/bin/sandbox-exec"
	macFile    = "hum-rattle-3237c1496-darwin-arm64.tar.gz"
	downloads  = "https://github.com/Hardt-LLC/hum/releases/download/"
)

type macKit struct {
	directory, tree string
	archive         vmAsset
	mode            func(string, bool) fs.FileMode
}

var macCompiler = macKit{
	directory: "mac-" + macRelease + "-darwin-arm64",
	tree:      macTreeDigest,
	archive:   vmAsset{macFile, downloads + macRelease + "/" + macFile, macBytes, macDigest},
	mode: func(name string, dir bool) fs.FileMode {
		if !proof.Allowed(name, dir, false) {
			return 0
		}
		if name == proof.Compiler {
			return 0700
		}
		return 0600
	},
}

const (
	maxMacFiles = 20000
	macLarge    = 4 << 20
)

type macInput struct {
	name string
	info fs.FileInfo
	sum  [sha256.Size]byte
	err  error
}

func (m *macInput) hash(r *os.Root, name string, buf []byte) error {
	f, err := r.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	got, err := f.Stat()
	if err != nil || !os.SameFile(got, m.info) || got.Mode() != m.info.Mode() ||
		!owned(got) || got.Sys().(*syscall.Stat_t).Nlink != 1 {
		return errIntegrity
	}
	h := sha256.New()
	n, err := io.CopyBuffer(h, io.LimitReader(f, m.info.Size()+1), buf)
	if err != nil || n != m.info.Size() {
		return errIntegrity
	}
	h.Sum(m.sum[:0])
	return nil
}

// Resolve a shared parent once for adjacent small files. Each leaf still
// needs its own no-follow open and identity check against the walk.
func hashMacBatch(r *os.Root, files []*macInput, buf []byte) error {
	if len(files) == 1 {
		return files[0].hash(r, files[0].name, buf)
	}
	dir := filepath.Dir(files[0].name)
	parent, err := openDir(r, dir, false)
	if err != nil {
		return err
	}
	defer parent.Close()
	for _, file := range files {
		if err := file.hash(parent, filepath.Base(file.name), buf); err != nil {
			return err
		}
	}
	// A directory handle survives a rename. Reject a detached batch.
	opened, err := parent.Stat(".")
	if err != nil {
		return err
	}
	current, err := r.Lstat(dir)
	if err != nil || !os.SameFile(opened, current) || !owned(current) || current.Mode().Perm()&0022 != 0 {
		return errIntegrity
	}
	return nil
}

// Read every byte on every invocation, including build-cache hits. Start
// large proofs during the walk, then share directory handles in bounded
// batches. Only the walk order determines the digest, matching kit/mac.py.
func (k macKit) digest(r *os.Root) (string, error) {
	var files []*macInput
	count := min(8, runtime.GOMAXPROCS(0))
	jobs := make(chan []*macInput, count)
	var workers sync.WaitGroup
	for range count {
		workers.Go(func() {
			buf := make([]byte, 128<<10)
			for batch := range jobs {
				batch[0].err = hashMacBatch(r, batch, buf)
			}
		})
	}
	left := int64(4 << 30)
	err := fs.WalkDir(r.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		st, err := entry.Info()
		if err != nil {
			return err
		}
		mode := k.mode(name, st.IsDir())
		if !owned(st) || st.Mode().Perm()&0022 != 0 || mode == 0 {
			return errIntegrity
		}
		if st.IsDir() {
			return nil
		}
		if !st.Mode().IsRegular() || st.Sys().(*syscall.Stat_t).Nlink != 1 || st.Size() > left ||
			st.Mode().Perm()&0111 != mode&0111 || st.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
			return errIntegrity
		}
		if len(files) >= maxMacFiles {
			return errIntegrity
		}
		left -= st.Size()
		files = append(files, &macInput{name: name, info: st})
		if st.Size() >= macLarge {
			jobs <- files[len(files)-1:]
		}
		return nil
	})
	for pending := files; err == nil && len(pending) != 0; {
		if pending[0].info.Size() >= macLarge {
			pending = pending[1:]
			continue
		}
		dir := filepath.Dir(pending[0].name)
		n := 1
		for n < min(128, len(pending)) && pending[n].info.Size() < macLarge && filepath.Dir(pending[n].name) == dir {
			n++
		}
		jobs <- pending[:n]
		pending = pending[n:]
	}
	close(jobs)
	workers.Wait()
	if err != nil {
		return "", err
	}
	h := sha256.New()
	for _, file := range files {
		if file.err != nil {
			return "", file.err
		}
		fmt.Fprintf(h, "%s\x00%d\x00", file.name, file.info.Size())
		h.Write(file.sum[:])
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

func (k macKit) unpack(r *os.Root, input io.Reader) error {
	t := tar.NewReader(input)
	left := int64(4 << 30)
	buf := make([]byte, 128<<10)
	for range maxMacFiles {
		h, err := t.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil || h.Typeflag != tar.TypeReg || h.Linkname != "" || h.Size < 0 || h.Size > left ||
			h.Name == "plan.json" && h.Size > proof.MaxPlan {
			return errIntegrity
		}
		mode := k.mode(h.Name, false)
		if mode == 0 {
			return errIntegrity
		}
		left -= h.Size
		if err := r.MkdirAll(filepath.Dir(h.Name), 0700); err != nil {
			return err
		}
		f, err := r.OpenFile(h.Name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return err
		}
		n, err := io.CopyBuffer(struct{ io.Writer }{f}, t, buf)
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
		if n != h.Size {
			return errIntegrity
		}
	}
	return errIntegrity
}

func (k macKit) install(r *os.Root, from string) error {
	if err := k.archive.fetch(r, from); err != nil {
		return err
	}
	f, err := r.Open(k.archive.name)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := r.Remove(k.archive.name); err != nil {
		return err
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer z.Close()
	return k.unpack(r, z)
}

func (k macKit) path(p *os.Root, install bool, from string) (string, error) {
	name := k.directory
	if _, err := p.Lstat(name); install && errors.Is(err, fs.ErrNotExist) {
		stage, err := os.MkdirTemp(p.Name(), ".install-mac-")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(stage)
		name = filepath.Base(stage)
	}
	r, err := openDir(p, name, true)
	if err != nil {
		return "", err
	}
	defer r.Close()
	if name != k.directory {
		if err := k.install(r, from); err != nil {
			return "", err
		}
	}
	sum, err := k.digest(r)
	if err != nil {
		return "", err
	}
	if sum != k.tree {
		return "", fmt.Errorf("%w: %s contents changed", errIntegrity, k.directory)
	}
	if name != k.directory {
		if err := p.Rename(name, k.directory); err != nil {
			return "", err
		}
	}
	return filepath.Join(p.Name(), k.directory), nil
}

var errMacSandbox = errors.New("the macOS sandbox is required; no other builder was started")

// Both targets share the exact compiler and proof inputs. The optional
// backend is a smaller, independently versioned download.
func macPaths(mode string, install bool, from string) (string, string, error) {
	if mode != "--mac" && mode != "--mac-native" {
		return "", "", errors.New("unknown Mac target")
	}
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" || os.Geteuid() == 0 {
		return "", "", fmt.Errorf("%s requires Apple Silicon and a non-root account", mode)
	}
	if st, err := os.Stat(macSandbox); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return "", "", errMacSandbox
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", err
	}
	if err := stableVMDir(home); err != nil {
		return "", "", err
	}
	p, err := parent(install)
	if err != nil {
		return "", "", err
	}
	defer p.Close()
	dir, err := macCompiler.path(p, install, from)
	if mode == "--mac" || err != nil && (install || !errors.Is(err, fs.ErrNotExist)) {
		return dir, "", err
	}
	// A compiler upgrade can leave a valid backend in place. Check it
	// before advising installation: a damaged backend must still block.
	backend, backendErr := macBackend.path(p, install, from)
	if backendErr != nil {
		return dir, "", backendErr
	}
	return dir, backend, err
}

// PrepareMac only installs files. No compiler or user code runs at install time.
func PrepareMac(mode string, install bool, from string) error {
	dir, backend, err := macPaths(mode, install, from)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !install {
			return fmt.Errorf("missing Mac tools; run hum toolchain install %s", mode)
		}
		return fmt.Errorf("cannot verify Mac compiler: %w", err)
	}
	fmt.Println("Verified experimental Apple Silicon cross-compiler:", dir)
	if backend != "" {
		fmt.Println("Verified macOS ARM64 backend:", backend)
		fmt.Println("Run hum dev for a sandboxed preview or hum build --mac-native for a Mac executable.")
	} else {
		fmt.Println("Run hum dev to preview locally. Use --mac to select Linux x86-64 output explicitly.")
	}
	return nil
}

// Source actions share only the audited snapshot and verified dependencies.
// Each has its own outputs and scratch directory. No network, home,
// subprocess creation, application launch, or other project files.
// Parameters are passed as data, never interpolated into the sandbox policy.
const macToolPolicy = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease" "kern.osversion" "kern.ostype" "kern.argmax"))
(allow process-exec (literal (param "BIN")))
(allow file-read* file-map-executable (literal (param "BIN")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
`

const macPolicy = macToolPolicy + `
(allow file-read-metadata (path-ancestors (param "KIT")) (path-ancestors (param "SOURCE")) (path-ancestors (param "OUT")))
(allow file-read* (literal (param "WORK")) (subpath (param "KIT")) (subpath (param "SOURCE"))
    (literal (param "EXTERNAL")) (literal (param "LIB")) (literal (param "DEPS"))
    (subpath (param "CACHE")) (literal (param "OUT")) (literal (param "EXTRA")))
(allow file-write* (subpath (param "CACHE")) (literal (param "OUT")) (literal (param "EXTRA")))`

func macCommand(ctx context.Context, bin, kit, work, product string, args []string) *exec.Cmd {
	out := filepath.Join(work, proof.AppOut, product)
	source, extra := filepath.Join(work, "app/src"), out
	policy := macPolicy
	flags := []string{"-D", "BIN=" + bin, "-D", "KIT=" + kit, "-D", "WORK=" + work}
	switch product {
	case "app.rtb":
		extra = filepath.Join(work, proof.AppOut, "app.rtg")
	case "app.verdict":
		// The only variable inputs to this action. In particular, the
		// verdict cannot consult sources, test proofs or earlier caches.
		source = filepath.Join(work, proof.AppOut, "app.rtb")
		flags = append(flags, "-D", "THEOREM="+filepath.Join(work, proof.AppOut, "app.theorem"))
		policy += "\n" + `(allow file-read* (literal (param "THEOREM")))`
		extra = out + ".0.partial"
	}
	flags = append(flags, "-D", "SOURCE="+source, "-D", "EXTERNAL="+filepath.Join(work, "external"),
		"-D", "LIB="+filepath.Join(work, proof.Bin, "lib"), "-D", "DEPS="+filepath.Join(work, proof.Bin, "external"),
		"-D", "OUT="+out, "-D", "CACHE="+out+".cache", "-D", "EXTRA="+extra, "-p", policy, bin)
	return sandboxTool(ctx, work, append(flags, args...))
}

func sandboxTool(ctx context.Context, work string, args []string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, macSandbox, args...)
	cmd.Dir, cmd.Env = work, []string{"HOME=/var/empty", "TMPDIR=/var/empty", "LC_ALL=C"}
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

func macStage(ctx context.Context, dir, work string, i int, args []string, pieces *theoremPieces) error {
	stage := proof.Stages[i]
	out := filepath.Join(work, proof.AppOut, stage.Product)
	cache := out + ".cache"
	if err := os.Mkdir(cache, 0700); err != nil {
		return err
	}
	if pieces != nil {
		pieces.dir = cache
		if err := pieces.restore(ctx); err != nil {
			return err
		}
	}
	cmd := macCommand(ctx, filepath.Join(dir, proof.Compiler), dir, work, stage.Product, args[1:])
	var log proof.Diagnostic
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return CompilerError(fmt.Sprintf("%s (%v)%s", stage.Label, err, log.Summary()))
	}
	if pieces == nil {
		if err := os.RemoveAll(cache); err != nil {
			return err
		}
	}
	products := []string{out}
	if i == 0 {
		products = append(products, filepath.Join(work, proof.AppOut, "app.rtg"))
	}
	for _, name := range products {
		st, err := os.Lstat(name)
		// With no tests, Rattle deliberately writes an empty test theorem.
		if err != nil || !st.Mode().IsRegular() || !owned(st) || st.Sys().(*syscall.Stat_t).Nlink != 1 ||
			(name == out && stage.Product != "app.tests.theorem" && st.Size() == 0) {
			return fmt.Errorf("%s: missing or invalid compiler output", stage.Label)
		}
		if err := os.Chmod(name, 0400); err != nil {
			return err
		}
	}
	return nil
}

// CompileMac verifies the installed tools even on a hit. Only a complete
// Rattle verdict authorizes linking an executable or committing new objects.
func CompileMac(parent context.Context, mode, work string, inputs BuildInputs) (*os.File, int64, error) {
	if err := stableVMDir(work); err != nil {
		return nil, 0, err
	}
	dir, backend, err := macPaths(mode, false, "")
	if err != nil {
		return nil, 0, fmt.Errorf("cannot use Mac compiler; check hum doctor %s: %w", mode, err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "plan.json"))
	if err != nil {
		return nil, 0, err
	}
	commands, err := proof.Parse(data, inputs.Optimize && backend == "")
	if err != nil {
		return nil, 0, err
	}
	// The source proofs run side by side. The final program check waits
	// for all of them, so it can use idle cores on larger hosts. Keep the
	// plan's bound on smaller machines and allow at most twice its width.
	verdict := commands[3]
	if i := slices.Index(verdict, "--threads"); i >= 0 {
		width, err := strconv.Atoi(verdict[i+1])
		if err != nil {
			return nil, 0, err
		}
		if available := runtime.GOMAXPROCS(0); available > width {
			verdict[i+1] = strconv.Itoa(min(available, 2*width))
		}
	}
	if backend != "" {
		// Same check_program, without building a throwaway Linux executable.
		// Only Hum may select this output format, never the input plan.
		commands[3] = slices.Insert(commands[3], 2, "--mir")
	}
	return inputs.compile(parent, mode, work, nil, func(cache *buildCache) (*os.File, int64, error) {
		return runMacCompiler(parent, dir, backend, work, commands, cache)
	})
}

// Bound disk and compiler concurrency. Reap all siblings before a caller
// can start the next sandbox, link a program or remove the private stage.
func macBatch(ctx context.Context, count int, run func(context.Context, int) error) error {
	if count == 0 {
		return ctx.Err()
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var workers sync.WaitGroup
	width := min(4, runtime.GOMAXPROCS(0), count)
	for start := range width {
		workers.Go(func() {
			for i := start; i < count && ctx.Err() == nil; i += width {
				if err := run(ctx, i); err != nil {
					cancel(err)
					return
				}
			}
		})
	}
	workers.Wait()
	return context.Cause(ctx)
}

// Independent sandbox actions share a private stage. Keep the primary
// diagnostic and join the other action before linking or removing the stage.
func macTogether(ctx context.Context, primary func() error, other func(context.Context) error) error {
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- other(child) }()
	if err := primary(); err != nil {
		cancel()
		<-done
		return err
	}
	if err := <-done; err != nil {
		return err
	}
	return ctx.Err()
}

func macProofInputs(ctx context.Context, dir, work string, commands [][]string, cache *buildCache) (*theoremPieces, error) {
	// The application theorem depends on the sources, not the bodies or tests.
	// Always generate both of those independently, including on a theorem hit.
	var pieces *theoremPieces
	err := macTogether(ctx, func() error {
		for i, args := range commands[:2] {
			if err := macStage(ctx, dir, work, i, args, nil); err != nil {
				return err
			}
		}
		return nil
	}, func(ctx context.Context) error {
		if cache != nil {
			hit, err := cache.restoreTheorem(filepath.Join(work, proof.AppOut))
			if hit || err != nil {
				return err
			}
			pieces = &theoremPieces{cache: cache}
		}
		return macStage(ctx, dir, work, 2, commands[2], pieces)
	})
	return pieces, err
}

func runMacCompiler(parent context.Context, dir, backend, work string, commands [][]string, cache *buildCache) (*os.File, int64, error) {
	if err := os.MkdirAll(filepath.Join(work, proof.AppOut), 0700); err != nil {
		return nil, 0, err
	}
	for _, path := range []string{"external", proof.Bin + "/external", proof.Bin + "/lib"} {
		if err := os.Symlink(filepath.Join(dir, path), filepath.Join(work, path)); err != nil {
			return nil, 0, err
		}
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	fmt.Fprintln(os.Stderr, "Checking Rattle with the experimental Apple Silicon cross-compiler. macOS sandbox, no network or VM.")
	pieces, err := macProofInputs(ctx, dir, work, commands, cache)
	if err != nil {
		return nil, 0, err
	}
	if pieces != nil {
		defer os.RemoveAll(pieces.dir)
	}
	build := filepath.Join(work, proof.AppOut)
	var program *os.File
	var size int64
	if cache != nil {
		// An application theorem alone never authorizes an executable.
		id, err := cache.actionID(filepath.Join(build, "app.rtb"), filepath.Join(build, "app.theorem"))
		if err != nil {
			return nil, 0, err
		}
		cache.verdict = id
		program, size = cache.lookup(work, "verdict")
	}
	if program == nil {
		program, size, err = macVerdict(ctx, dir, backend, work, commands[3], cache)
	}
	if err == nil && pieces != nil && ctx.Err() == nil {
		saveErr := pieces.save(ctx)
		if saveErr == nil && ctx.Err() == nil {
			saveErr = cache.saveTheorem(build)
		}
		if saveErr != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "Could not save application proofs; using the checked build directly.")
		}
	}
	return program, size, err
}

func macVerdict(ctx context.Context, dir, backend, work string, args []string, cache *buildCache) (*os.File, int64, error) {
	verdict := func() error { return macStage(ctx, dir, work, 3, args, nil) }
	build := filepath.Join(work, proof.AppOut)
	path := filepath.Join(build, "app.verdict")
	if backend != "" {
		// The port consumes the sealed bodies, not the verifier's MIR.
		// Only prepare private, unlinked objects while the verdict runs.
		var objects macObjects
		if err := macTogether(ctx, verdict, func(ctx context.Context) error {
			return objects.prepare(ctx, dir, backend, work, args, cache)
		}); err != nil {
			return nil, 0, err
		}
		if err := os.Remove(path); err != nil {
			return nil, 0, err
		}
		return objects.link(ctx, dir, backend, build, cache)
	}
	if err := verdict(); err != nil {
		return nil, 0, err
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	if err := os.Remove(path); err != nil {
		f.Close()
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > resultSize {
		f.Close()
		return nil, 0, errors.New("invalid Mac compiler verdict")
	}
	e, err := elf.NewFile(f)
	if err != nil || e.Class != elf.ELFCLASS64 || e.Data != elf.ELFDATA2LSB || e.Machine != elf.EM_X86_64 || e.Type != elf.ET_EXEC && e.Type != elf.ET_DYN {
		f.Close()
		return nil, 0, errors.New("verdict is not a Linux x86-64 executable")
	}
	return f, st.Size(), nil
}
