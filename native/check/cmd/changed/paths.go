package main

import (
	"errors"
	"os"
	"os/exec"
	"path"
	"slices"
	"strings"
)

func changedPaths() ([]string, error) {
	// Pin both roots: Git must never discover a parent checkout. Git itself
	// resolves .git files for linked worktrees just as it does directories.
	cmd := exec.Command("git", "--git-dir=.git", "--work-tree=.", "--no-optional-locks",
		"-c", "core.fsmonitor=false", "-c", "core.hooksPath="+os.DevNull,
		"status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=none", "--untracked-files=all")
	// Inherited Git state (e.g. an alternate index from a hook) must not
	// redirect discovery. Do not fetch missing objects in a partial clone.
	cmd.Env = append(slices.DeleteFunc(os.Environ(), func(v string) bool { return strings.HasPrefix(v, "GIT_") }),
		"GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=")
	var status, warnings strings.Builder
	cmd.Stdout, cmd.Stderr = &status, &warnings
	if err := cmd.Run(); err != nil || warnings.Len() != 0 {
		// Git can warn about inaccessible directories and still exit zero.
		// Its diagnostics can also contain arbitrary path names.
		return nil, errors.New("cannot read complete Git status from the checkout root")
	}
	return parseChangedStatus(status.String())
}

func parseChangedStatus(status string) ([]string, error) {
	var paths []string
	for status != "" {
		record, rest, ok := strings.Cut(status, "\x00")
		if !ok || len(record) < 4 || record[2] != ' ' {
			return nil, errors.New("malformed Git status record")
		}
		status = rest
		xy, name := record[:2], record[3:]
		switch xy {
		case "DD", "AU", "UD", "UA", "DU", "AA", "UU":
			return nil, errors.New("resolve Git conflicts before selecting checks")
		case "??", " M", " T", " A", " D", "M ", "MM", "MT", "MD", "T ", "TM", "TT", "TD", "A ", "AM", "AT", "AD", "D ":
			// With renames disabled, Git reports both sides independently.
		default:
			return nil, errors.New("unexpected Git status code")
		}
		dir := xy == "??" && strings.HasSuffix(name, "/")
		p := name
		if dir {
			p = strings.TrimSuffix(name, "/")
		}
		if path.Clean(p) != p || p == "." || p == ".." || strings.HasPrefix(p, "../") || path.IsAbs(p) {
			return nil, errors.New("invalid Git status path")
		}
		// With -uall Git still collapses an untracked embedded checkout to
		// one directory record. Do not drop ordinary paths inside tracked or
		// partially tracked directories, or inspect the other project's files.
		if dir && !strings.Contains(p, "/") {
			marker, err := os.Lstat(p + "/.git")
			if err == nil && (marker.IsDir() || marker.Mode().IsRegular()) {
				continue
			}
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, errors.New("cannot inspect untracked directory marker")
			}
		}
		paths = append(paths, name)
	}
	slices.Sort(paths)
	return slices.Compact(paths), nil
}
