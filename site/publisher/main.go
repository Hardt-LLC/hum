// Command publisher renders the real Rattle guide and the reviewed demo binaries.
// It is run from the repository root by site/build.sh, with the Go standard library only.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// Abort the current staged build on the first failure, unwinding file handles
// and temporary directories without publishing anything. Do not catch Go bugs.
type publishError struct{ error }

func check(err error) {
	if err != nil {
		panic(publishError{err})
	}
}
func must[T any](value T, err error) T   { check(err); return value }
func fail(format string, args ...any)    { check(fmt.Errorf(format, args...)) }
func mustMkdir(path string)              { check(os.MkdirAll(path, 0755)) }
func save(dir, name string, data []byte) { check(os.WriteFile(filepath.Join(dir, name), data, 0644)) }

// Input paths are manifest entries, not glob patterns. Refuse directory links
// too: a regular leaf under a linked source tree is not a reviewed input.
func input(root, name string) (string, fs.FileInfo) {
	if !fs.ValidPath(name) || name == "." || strings.Contains(name, `\`) {
		fail("invalid input path: %s", name)
	}
	path := filepath.Join(root, name)
	parent := filepath.Dir(path)
	if must(filepath.EvalSymlinks(parent)) != parent {
		fail("linked input directory: %s", parent)
	}
	return path, must(os.Lstat(path))
}
func regular(root, name string) string {
	path, info := input(root, name)
	if !info.Mode().IsRegular() {
		fail("expected regular input: %s", path)
	}
	return path
}
func read(name string) []byte { return must(os.ReadFile(regular(".", name))) }
func copyFile(root, name, output string) {
	in := must(os.Open(regular(root, name)))
	defer in.Close()
	out := must(os.Create(output))
	defer out.Close()
	_, err := io.Copy(out, in)
	check(err)
	check(out.Close())
}
func fileList(name string) []string {
	var list []string
	for _, line := range strings.Split(strings.TrimSpace(string(read(name))), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			fail("invalid row in %s", name)
		}
		for _, file := range fields[1:] {
			list = append(list, filepath.Join(fields[0], file))
		}
	}
	return list
}

type boundedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		return 0, fmt.Errorf("worker output exceeds %d bytes", b.limit)
	}
	return b.Buffer.Write(p)
}

// Do not expose application service settings or arbitrary credentials to the worker.
func worker(pkg, candidate, stdin string, limit int, args ...string) []byte {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "./hum", append([]string{"worker", pkg}, args...)...)
	cmd.Env = []string{}
	for _, key := range []string{"PATH", "HOME", "HUM_LOCAL_RATTLE", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	if candidate != "" {
		cmd.Env = append(cmd.Env, "HUM_CANDIDATE="+must(filepath.Abs(candidate)))
	}
	// Do not embed bytes.Buffer's ReaderFrom: all writes must pass through the cap.
	b := boundedBuffer{limit: limit}
	cmd.Stdout = struct{ io.Writer }{&b}
	cmd.Stderr = os.Stderr
	cmd.Stdin = strings.NewReader(stdin)
	if err := cmd.Run(); err != nil {
		fail("%s worker: %v", pkg, err)
	}
	return b.Bytes()
}

const origin = "https://hardt-llc.github.io/hum/"

type page struct {
	title, description, icon, css, script, canonical string
	browser                                          bool
}

func document(p page, body string) string {
	e := html.EscapeString
	var b strings.Builder
	b.WriteString(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>` + e(p.title) + `</title>`)
	if p.description != "" {
		b.WriteString(`<meta name="description" content="` + e(p.description) + `">`)
	}
	if p.canonical != "" {
		b.WriteString(`<link rel="canonical" href="` + e(p.canonical) + `">`)
		image := origin + "assets/hummingbird.webp"
		if p.canonical == origin {
			image = origin + "assets/hum-inbox.jpg"
			b.WriteString(`<meta name="twitter:card" content="summary_large_image"><meta property="og:image:alt" content="Hum: Build with your agent. Check who gets in.">`)
		}
		for _, pair := range [][2]string{{"title", p.title}, {"description", p.description}, {"type", "website"}, {"url", p.canonical}, {"image", image}} {
			b.WriteString(`<meta property="og:` + pair[0] + `" content="` + e(pair[1]) + `">`)
		}
	}
	if p.icon == "" {
		p.icon = "data:,"
	}
	b.WriteString(`<link rel="icon" href="` + e(p.icon) + `">`)
	if p.css != "" {
		b.WriteString(`<link rel="stylesheet" href="` + e(p.css) + `">`)
	}
	b.WriteString(`</head><body><div id="hum-root">`)
	b.WriteString(body)
	b.WriteString(`</div>`)
	if p.browser {
		b.WriteString(`<p id="hum-error" role="alert" hidden></p><script type="module" src="./local.js"></script>`)
	}
	if p.script != "" {
		b.WriteString(`<script type="module" src="` + e(p.script) + `"></script>`)
	}
	b.WriteString(`</body></html>`)
	return b.String()
}

var chapterPath = regexp.MustCompile(`^docs/([a-z-]+)\.html$`)

func renderSite(output string, frames []byte) []string {
	if !utf8.Valid(frames) || bytes.ContainsAny(frames, "\r\x00") {
		fail("invalid site frame encoding")
	}
	lines := strings.Split(strings.TrimSuffix(string(frames), "\n"), "\n")
	var index map[string]string
	check(json.Unmarshal([]byte(lines[len(lines)-1]), &index))
	if len(index) == 0 {
		fail("missing search index")
	}
	save(output, "assets/docs.js", []byte("import { setupSearch } from './site.js';\nsetupSearch("+string(must(json.Marshal(index)))+");\n"))
	seen := map[string]bool{}
	var chapters []string
	mustMkdir(filepath.Join(output, "docs"))
	for _, line := range lines[:len(lines)-1] {
		f := strings.Split(line, "\t")
		if len(f) != 4 || f[1] == "" || f[3] == "" || seen[f[0]] {
			fail("invalid or duplicate site frame")
		}
		file := f[0]
		base, script := "./assets/", "site.js"
		if guide := chapterPath.FindStringSubmatch(file); guide != nil {
			chapters = append(chapters, guide[1])
			base, script = "../assets/", "docs.js"
		} else if file != "index.html" {
			fail("invalid guide path: %q", file)
		}
		canonical := origin + file
		if filepath.Base(file) == "index.html" {
			canonical = strings.TrimSuffix(canonical, "index.html")
		}
		p := page{title: f[1], description: f[2], icon: base + "mark.svg", css: base + "site.css", script: base + script, canonical: canonical}
		save(output, file, []byte(document(p, f[3])))
		seen[file] = true
	}
	if !seen["index.html"] || !seen["docs/index.html"] {
		fail("missing overview or guide landing page")
	}
	return chapters
}
func publish() {
	if len(os.Args) == 3 && (os.Args[1] == "--cli" || os.Args[1] == "--release") {
		standalone(os.Args[2], os.Args[1] == "--release")
		return
	}
	if len(os.Args) != 1 {
		fail("usage: bash site/build.sh [--cli DIR | --release DIR]")
	}
	assets := fileList("site/assets.files")
	stage := must(os.MkdirTemp(".hum", ".publish-"))
	defer os.RemoveAll(stage)
	output := filepath.Join(stage, "site")
	mustMkdir(filepath.Join(output, "assets"))
	for _, asset := range assets {
		copyFile(".", asset, filepath.Join(output, "assets", filepath.Base(asset)))
	}
	chapters := renderSite(output, worker("site", "", "", 8<<20, "--export"))
	build := "builds/" + revision() + "/"
	dist := filepath.Join(output, build)
	mustMkdir(dist)
	archives(dist, stage, assets, chapters)
	check(os.Rename(filepath.Join(dist, "hum.tar.gz"), filepath.Join(output, "hum.tar.gz")))
	binaries(dist, stage, origin+build, false)
	// The short installer URL and the original download links always describe
	// the same snapshot. Pages dereferences hard links during artifact upload.
	for _, archive := range must(filepath.Glob(filepath.Join(dist, "hum-*.tar.gz"))) {
		check(os.Link(archive, filepath.Join(output, filepath.Base(archive))))
	}
	for _, file := range []string{"install.sh", "REVISION"} {
		check(os.Link(filepath.Join(dist, file), filepath.Join(output, file)))
	}
	demos(output)
	// Keep the previous publication intact on download, worker or archive errors.
	old := filepath.Join(stage, "previous")
	dest := ".hum/site"
	_, err := os.Lstat(dest)
	hadOld := !os.IsNotExist(err)
	if hadOld {
		check(err)
		check(os.Rename(dest, old))
	}
	if err = os.Rename(output, dest); err != nil {
		if hadOld {
			check(os.Rename(old, dest))
		}
		check(err)
	}
	fmt.Printf("Rendered the overview, %d guides, downloads and three demos in .hum/site/\n", len(chapters))
}
func main() {
	defer func() {
		if r := recover(); r != nil {
			if e, ok := r.(publishError); ok {
				fmt.Fprintln(os.Stderr, "Cannot publish site:", e.error)
				os.Exit(1)
			}
			panic(r)
		}
	}()
	publish()
}
