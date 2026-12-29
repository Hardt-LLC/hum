package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func pathsGit(t *testing.T, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=Test", "-c", "user.email=test@example.invalid"}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %q: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func pathsRepo(t *testing.T) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Chdir(t.TempDir())
	pathsGit(t, "init", "-q")
}

func pathsWrite(t *testing.T, name, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
}

func wantPaths(t *testing.T, want ...string) {
	t.Helper()
	got, err := changedPaths()
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("changedPaths() = %q, %v; want %q", got, err, want)
	}
}

func TestChangedPathsWorkingTree(t *testing.T) {
	pathsRepo(t)
	pathsWrite(t, ".gitignore", "build/\n")
	for _, name := range []string{"deleted", "edited", "old", "staged", "tracked/original"} {
		pathsWrite(t, name, "original contents\n")
	}
	pathsGit(t, "add", ".")
	pathsGit(t, "commit", "-qm", "baseline")
	pathsWrite(t, "build/output", "ignored")
	pathsGit(t, "init", "-q", "unrelated checkout")
	pathsGit(t, "worktree", "add", "-q", "--detach", "linked checkout")
	wantPaths(t)

	pathsGit(t, "mv", "old", "new")
	pathsGit(t, "rm", "deleted")
	pathsWrite(t, "staged", "staged contents")
	pathsGit(t, "add", "staged")
	pathsWrite(t, "staged", "modified again")
	pathsWrite(t, "edited", "unstaged contents")
	pathsWrite(t, "--new \t\nfile", "untracked")
	pathsGit(t, "init", "-q", "tracked")
	pathsWrite(t, "tracked/new", "untracked but not unrelated")
	pathsWrite(t, "deeper/inner/file", "nested repository")
	pathsGit(t, "init", "-q", "deeper/inner")
	wantPaths(t, "--new \t\nfile", "deeper/inner/", "deleted", "edited", "new", "old", "staged", "tracked/new")

	t.Chdir("linked checkout")
	pathsWrite(t, "worktree-only", "untracked")
	wantPaths(t, "worktree-only")
}

func TestChangedPathsRejectsParentAndBadIndex(t *testing.T) {
	pathsRepo(t)
	pathsWrite(t, "child/file", "private-name")
	t.Run("subdirectory", func(t *testing.T) {
		t.Chdir("child")
		if got, err := changedPaths(); err == nil || len(got) != 0 {
			t.Fatalf("accepted parent repository: %q, %v", got, err)
		}
	})
	pathsWrite(t, ".git/index", "corrupt index")
	if got, err := changedPaths(); err == nil || len(got) != 0 {
		t.Fatalf("accepted unreadable status: %q, %v", got, err)
	}
}

func TestChangedPathsUnmerged(t *testing.T) {
	pathsRepo(t)
	pathsWrite(t, "sensitive-name", "ours")
	pathsGit(t, "add", ".")
	ours := pathsGit(t, "rev-parse", ":sensitive-name")
	pathsWrite(t, "sensitive-name", "theirs")
	theirs := pathsGit(t, "hash-object", "-w", "sensitive-name")
	pathsGit(t, "update-index", "--force-remove", "sensitive-name")
	// Install real stage-2 and stage-3 entries for an add/add conflict.
	cmd := exec.Command("git", "--git-dir=.git", "update-index", "--index-info")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "GIT_CONFIG_NOSYSTEM=1"}
	cmd.Stdin = strings.NewReader("100644 " + ours + " 2\tsensitive-name\n100644 " + theirs + " 3\tsensitive-name\n")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("setting up merge: %v: %s", err, out)
	}
	pathsWrite(t, "before", "ordinary")
	pathsGit(t, "add", "before")
	got, err := changedPaths()
	if err == nil || len(got) != 0 || strings.Contains(err.Error(), "sensitive-name") {
		t.Fatalf("conflict leaked paths or succeeded: %q, %v", got, err)
	}
}

func TestChangedPathsIncludesDirtySubmodule(t *testing.T) {
	pathsRepo(t)
	source := t.TempDir()
	pathsGit(t, "init", "-q", source)
	pathsGit(t, "-C", source, "commit", "--allow-empty", "-qm", "initial")
	pathsGit(t, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", source, "dependency")
	pathsGit(t, "commit", "-qm", "add dependency")
	pathsGit(t, "config", "submodule.dependency.ignore", "all")
	pathsWrite(t, "dependency/new", "untracked")
	wantPaths(t, "dependency")
}

func TestStatusRejectsMalformedTail(t *testing.T) {
	for _, tail := range []string{"?? unfinished", "\x00", "M\x00", " M!bad\x00", "?? \x00", "XX bad\x00", "R  bad\x00", "?? ../bad\x00", "?? /bad\x00"} {
		got, err := parseChangedStatus(" M valid\x00" + tail)
		if err == nil || len(got) != 0 {
			t.Errorf("accepted malformed tail %q: %q, %v", tail, got, err)
		}
	}
}
