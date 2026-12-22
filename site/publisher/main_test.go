package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func rejects(t *testing.T, action func()) {
	t.Helper()
	defer func() {
		if _, ok := recover().(publishError); !ok {
			t.Error("expected a publishing error")
		}
	}()
	action()
}

func TestWorkerPages(t *testing.T) {
	frames := "index.html\tHum\tIntro\t<header>Hi</header>\ndocs/index.html\tA & B\tLearn <now>\t<article>Search here</article>\n{\"./index.html\":\"search term\"}\n"
	dir := t.TempDir()
	mustMkdir(filepath.Join(dir, "assets"))
	chapters := renderSite(dir, []byte(frames))
	if strings.Join(chapters, ",") != "index" {
		t.Fatal(chapters)
	}
	page := string(must(os.ReadFile(filepath.Join(dir, "docs/index.html"))))
	for _, fragment := range []string{"A &amp; B", "Learn &lt;now&gt;", "<article>Search here</article>", `src="../assets/docs.js"`, `href="https://hardt-llc.github.io/hum/docs/"`} {
		if !strings.Contains(page, fragment) {
			t.Error("missing", fragment)
		}
	}
	if !strings.Contains(string(must(os.ReadFile(filepath.Join(dir, "assets/docs.js")))), `"./index.html":"search term"`) {
		t.Error("missing worker search data")
	}
	for _, invalid := range []string{strings.Replace(frames, "docs/index.html", "../escape.html", 1), strings.Replace(frames, "docs/index.html", "index.html", 1), strings.Replace(frames, "search term\"}", "truncated", 1)} {
		rejects(t, func() { renderSite(dir, []byte(invalid)) })
	}
}

func TestCachedBrowserAssetMustMatchPin(t *testing.T) {
	file := filepath.Join(must(filepath.EvalSymlinks(t.TempDir())), "cache.wasm")
	digest := sha256.Sum256([]byte("pinned"))
	check(os.WriteFile(file, []byte("pinned"), 0600))
	fetch := func() []byte { return pinned("https://invalid.invalid/unused", file, sha256.New(), digest[:]) }
	if string(fetch()) != "pinned" {
		t.Fatal("wrong cached asset")
	}
	check(os.WriteFile(file, []byte("changed"), 0600))
	rejects(t, func() { fetch() })
}

func TestReviewedArchive(t *testing.T) {
	root := t.TempDir()
	mustMkdir(filepath.Join(root, "src"))
	check(os.WriteFile(filepath.Join(root, "app.js"), []byte("reviewed"), 0644))
	check(os.WriteFile(filepath.Join(root, "secret"), []byte("private"), 0600))
	link := filepath.Join(root, "src/app.js")
	check(os.Symlink("../app.js", link))
	entries := archiveFiles{"app.js": {source: "app.js"}, "src/app.js": {source: "src/app.js", link: "../app.js"}}
	output := filepath.Join(t.TempDir(), "app.tar.gz")
	pack(output, root, repositoryArchive, entries)
	f := must(os.Open(output))
	defer f.Close()
	z := must(gzip.NewReader(f))
	defer z.Close()
	r := tar.NewReader(z)
	if h := must(r.Next()); h.Name != "app.js" || h.Typeflag != tar.TypeReg {
		t.Fatal(h)
	}
	if h := must(r.Next()); h.Name != "src/app.js" || h.Typeflag != tar.TypeSymlink || h.Linkname != "../app.js" {
		t.Fatal(h)
	}
	if _, err := r.Next(); err == nil {
		t.Fatal("unexpected archive member")
	}
	check(os.Remove(link))
	check(os.Symlink("../secret", link))
	rejects(t, func() { pack(output, root, repositoryArchive, entries) })
	rejects(t, func() { pack(output, root, repositoryArchive, archiveFiles{"src/app.js": {source: "src/app.js"}}) })
	check(os.Symlink("src", filepath.Join(root, "alias")))
	rejects(t, func() { pack(output, root, repositoryArchive, archiveFiles{"alias/app.js": {source: "alias/app.js"}}) })
}
