package toolchain

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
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

// The pinned translator emits 000.ll (data), then numbered code modules.
// Preserve numeric link order. Only the current translation selects objects;
// a previous, longer program cannot contribute extra modules.
func (m *macObjects) compileModules(ctx context.Context, kit, tools, ir, obj string, cache *buildCache) error {
	files, err := os.ReadDir(ir)
	if err != nil || len(files) < 2 {
		return errors.New("missing ARM64 translation modules")
	}
	if err := os.Mkdir(obj, 0700); err != nil {
		return err
	}
	m.paths = make([]string, len(files))
	var jobs []moduleJob
	for i := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := fmt.Sprintf("%03d", i)
		input := filepath.Join(ir, name+".ll")
		if err := sealOutput("rattle-arm64", input); err != nil {
			return err
		}
		output := filepath.Join(obj, name, "app.o")
		if cache != nil && i < objectSlots {
			id, err := cache.actionID(input)
			if err != nil {
				return err
			}
			entry := cacheEntry{slot: cache.slot + "-" + name, id: id}
			if path, _, err := cache.materialize(entry, obj, resultSize); err == nil {
				m.paths[i] = path
				m.reused++
				continue
			} else if !errors.Is(err, fs.ErrNotExist) {
				m.invalid = true
			}
			m.pending = append(m.pending, pendingObject{entry, output})
		}
		jobs = append(jobs, moduleJob{input, output})
		m.paths[i] = output
	}
	// Each llc process has a separate sandbox and output directory.
	return macBatch(ctx, len(jobs), func(ctx context.Context, i int) error {
		job := jobs[i]
		return backendStep(ctx, kit, tools, job.input, "llc", job.output,
			"-O0", "-filetype=obj", "-relocation-model=pic", "-o", job.output, job.input)
	})
}
