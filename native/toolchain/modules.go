package toolchain

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
)

// Limit retained objects, not the number or size of modules we can build.
// Slots are overwritten across projects and CLI upgrades, like the final app.
const (
	objectSlots = 8
	maxObject   = 8 << 20
)

type pendingObject struct {
	entry cacheEntry
	path  string
}

// Only retain outputs of a successful link and Mach-O validation.
func (o pendingObject) save(cache *buildCache) error {
	f, err := os.OpenFile(o.path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() > maxObject {
		return err
	}
	return cache.store(o.entry, f, st.Size())
}

type moduleJob struct {
	input, output string
}

// Each llc process has a separate sandbox and output directory. Keep the
// first error and reap every sibling before the caller can link or clean up.
func compileObjects(ctx context.Context, kit, tools string, jobs []moduleJob) error {
	if len(jobs) == 0 {
		return ctx.Err()
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var workers sync.WaitGroup
	width := min(4, runtime.GOMAXPROCS(0), len(jobs))
	for start := range width {
		workers.Go(func() {
			for i := start; i < len(jobs) && ctx.Err() == nil; i += width {
				job := jobs[i]
				if err := backendStep(ctx, kit, tools, job.input, "llc", job.output,
					"-O0", "-filetype=obj", "-relocation-model=pic", "-o", job.output, job.input); err != nil {
					cancel(err)
					return
				}
			}
		})
	}
	workers.Wait()
	return context.Cause(ctx)
}

// The pinned translator emits 000.ll (data), then numbered code modules.
// Preserve numeric link order. Only the current translation selects objects;
// a previous, longer program cannot contribute extra modules.
func compileModules(ctx context.Context, kit, tools, ir, obj string, cache *buildCache) ([]string, []pendingObject, error) {
	files, err := os.ReadDir(ir)
	if err != nil || len(files) < 2 {
		return nil, nil, errors.New("missing ARM64 translation modules")
	}
	if err := os.Mkdir(obj, 0700); err != nil {
		return nil, nil, err
	}
	objects := make([]string, len(files))
	var pending []pendingObject
	var jobs []moduleJob
	for i := range files {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		name := fmt.Sprintf("%03d", i)
		input := filepath.Join(ir, name+".ll")
		if err := sealOutput("rattle-arm64", input); err != nil {
			return nil, nil, err
		}
		output := filepath.Join(obj, name, "app.o")
		if cache != nil && i < objectSlots {
			id, err := cache.actionID(input)
			if err != nil {
				return nil, nil, err
			}
			entry := cacheEntry{slot: cache.slot + "-" + name, id: id}
			if path, _, err := cache.materialize(entry, obj); err == nil {
				objects[i] = path
				continue
			} else if !errors.Is(err, fs.ErrNotExist) {
				fmt.Fprintln(os.Stderr, "Ignored an invalid cached ARM64 object; recompiling the module.")
			}
			pending = append(pending, pendingObject{entry, output})
		}
		jobs = append(jobs, moduleJob{input, output})
		objects[i] = output
	}
	if err := compileObjects(ctx, kit, tools, jobs); err != nil {
		return nil, nil, err
	}
	if reused := len(objects) - len(jobs); reused > 0 {
		fmt.Fprintf(os.Stderr, "Reused ARM64 objects for %d of %d modules.\n", reused, len(objects))
	}
	return objects, pending, nil
}
