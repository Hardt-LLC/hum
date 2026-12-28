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
	reused := 0
	for i := range files {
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
				reused++
				continue
			} else if !errors.Is(err, fs.ErrNotExist) {
				fmt.Fprintln(os.Stderr, "Ignored an invalid cached ARM64 object; recompiling the module.")
			}
			pending = append(pending, pendingObject{entry, output})
		}
		if err := backendStep(ctx, kit, tools, input, "llc", output, "-O0", "-filetype=obj", "-relocation-model=pic", "-o", output, input); err != nil {
			return nil, nil, err
		}
		objects[i] = output
	}
	if reused > 0 {
		fmt.Fprintf(os.Stderr, "Reused ARM64 objects for %d of %d modules.\n", reused, len(objects))
	}
	return objects, pending, nil
}
