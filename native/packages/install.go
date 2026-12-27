package packages

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"slices"
)

func unchanged(project *os.Root, original []pin) error {
	current, err := parseLock(project)
	if err != nil {
		return err
	}
	if !slices.EqualFunc(current, original, func(a, b pin) bool { return a.Name == b.Name && a.Source == b.Source && maps.Equal(a.Files, b.Files) }) {
		return errors.New("Package lock changed during installation.")
	}
	return nil
}
func absentDestination(project *os.Root, name string) error {
	v, err := exists(project, vendor)
	if err != nil || !v {
		return err
	}
	dir, err := openDir(project, vendor)
	if err != nil {
		return err
	}
	defer dir.Close()
	present, err := exists(dir, name)
	if err != nil {
		return err
	}
	if present {
		return fmt.Errorf("Package appeared during installation: %s", path.Join(vendor, name))
	}
	return nil
}

func install(project *os.Root, cmd string, request *pin, out io.Writer) (err error) {
	if err := project.Mkdir(stage, 0700); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("%s exists; another writer may be active.", stage)
		}
		return err
	}
	staging, err := openDir(project, stage)
	if err != nil {
		return err
	}
	defer staging.Close()
	identity, err := staging.Stat(".")
	if err != nil {
		return err
	}
	preserve := false
	defer func() {
		if preserve {
			return
		}
		current, e := project.Lstat(stage)
		if e == nil && !os.SameFile(identity, current) {
			e = errors.New("Staging directory changed; refusing to remove it.")
		}
		if e == nil {
			e = project.RemoveAll(stage)
		}
		err = errors.Join(err, e)
	}()
	original, err := parseLock(project)
	if err != nil {
		return err
	}
	missing, err := verify(project, original, cmd != "install")
	if err != nil {
		return err
	}
	var pending []pin
	if request == nil {
		// Finish every download and hash check before publishing the first pin.
		for _, p := range original {
			if missing[p.Name] {
				if _, err := materialize(project, staging, p); err != nil {
					return err
				}
				pending = append(pending, p)
			}
		}
		if len(pending) > 0 {
			if err := unchanged(project, original); err != nil {
				return err
			}
			for _, p := range pending {
				if err := absentDestination(project, p.Name); err != nil {
					return err
				}
			}
		}
	} else {
		index := slices.IndexFunc(original, func(p pin) bool { return p.Name == request.Name })
		if cmd == "update" {
			if index < 0 || original[index].Source.Type != "catalog" {
				return fmt.Errorf("Not locked from the catalog: %s", request.Name)
			}
			if original[index].Source.Version == request.Source.Version {
				return fmt.Errorf("Already locked at %s.", request.Source.Version)
			}
		} else {
			if index >= 0 {
				return fmt.Errorf("Package already locked: %s", request.Name)
			}
			if len(original) >= maxPackages {
				return errors.New("Too many packages.")
			}
		}
		p, err := materialize(project, staging, *request)
		if err != nil {
			return err
		}
		pending = []pin{p}
		next := slices.Clone(original)
		if index >= 0 {
			next[index] = p
		} else {
			next = append(next, p)
		}
		slices.SortFunc(next, func(a, b pin) int { return cmp.Compare(a.Name, b.Name) })
		b, err := json.MarshalIndent(manifest{1, next}, "", "  ")
		if err != nil {
			return err
		}
		b = append(b, '\n')
		if len(b) > maxBytes {
			return errors.New("Package lock exceeds size limit.")
		}
		if err := writeNew(staging, ".lock", b); err != nil {
			return err
		}
		if err := unchanged(project, original); err != nil {
			return err
		}
		dest := path.Join(vendor, p.Name)
		retired := path.Join(stage, ".previous")
		replacing := index >= 0 && !missing[p.Name]
		if replacing {
			dir, err := openDir(project, vendor)
			if err != nil {
				return err
			}
			dir.Close()
			if err := project.Rename(dest, retired); err != nil {
				return err
			}
		}
		// Retire the old pin, verify exactly what we would discard, then publish
		// the lock first. A stopped writer leaves an absent, restorable package,
		// not a usable directory with an unpinned generated BUILD file.
		publish := func() error {
			if replacing {
				if err := verifyPackage(staging, ".previous", original[index], true); err != nil {
					return err
				}
			}
			if err := absentDestination(project, p.Name); err != nil {
				return err
			}
			return project.Rename(path.Join(stage, ".lock"), lockName)
		}
		if err := publish(); err != nil {
			if replacing {
				preserve = true
				if e := absentDestination(project, p.Name); e != nil {
					return errors.Join(err, fmt.Errorf("Concurrent edit: recover the previous package from %s: %w", retired, e))
				}
				if e := project.Rename(retired, dest); e != nil {
					return errors.Join(err, fmt.Errorf("Recover the previous package from %s: %w", retired, e))
				}
				preserve = false
			}
			return err
		}
	}
	if len(pending) > 0 {
		v, err := exists(project, vendor)
		if err != nil {
			return err
		}
		if !v {
			if err := project.Mkdir(vendor, 0777); err != nil {
				return err
			}
		}
		for _, p := range pending {
			if err := absentDestination(project, p.Name); err != nil {
				return err
			}
			if err := project.Rename(path.Join(stage, p.Name), path.Join(vendor, p.Name)); err != nil {
				return err
			}
		}
	}
	if request == nil {
		_, err = fmt.Fprintf(out, "Restored %d package(s).\n", len(pending))
	} else {
		action := "Installed"
		if cmd == "update" {
			action = "Updated"
		}
		_, err = fmt.Fprintln(out, action, describe(request.Name, request.Source))
	}
	return err
}
