package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// Address downloads by their digest. Never execute package lifecycle scripts,
// trust an unpacked node_modules directory, or extract arbitrary tar paths.
func pinned(address, cache string, sum hash.Hash, digest []byte) []byte {
	u := must(url.Parse(address))
	if u.Scheme != "https" || u.Host == "" || u.User != nil || len(digest) != sum.Size() {
		fail("invalid asset pin for %s", address)
	}
	_, err := os.Lstat(cache)
	cached := !os.IsNotExist(err)
	const limit = 24 << 20
	var data []byte
	if cached {
		check(err)
		path, info := input(filepath.Dir(cache), filepath.Base(cache))
		if !info.Mode().IsRegular() || info.Size() > limit {
			fail("invalid asset cache: %s", path)
		}
		data = must(os.ReadFile(path))
	} else {
		client := http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res := must(client.Get(address))
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			fail("fetch %s: %s", address, res.Status)
		}
		data = must(io.ReadAll(io.LimitReader(res.Body, limit+1)))
	}
	if len(data) > limit {
		fail("asset too large: %s", address)
	}
	sum.Write(data)
	if !bytes.Equal(sum.Sum(nil), digest) {
		fail("checksum mismatch for %s (cache: %s)", address, cache)
	}
	if !cached {
		f := must(os.CreateTemp(filepath.Dir(cache), ".asset-*"))
		defer os.Remove(f.Name())
		defer f.Close()
		_, err = f.Write(data)
		check(err)
		check(f.Close())
		check(os.Rename(f.Name(), cache))
	}
	return data
}
func sqlite(dir string) {
	var lock struct {
		Packages map[string]struct{ Resolved, Integrity string }
	}
	check(json.Unmarshal(read("package-lock.json"), &lock))
	pin := lock.Packages["node_modules/sql.js"]
	if !strings.HasPrefix(pin.Integrity, "sha512-") || !strings.HasPrefix(pin.Resolved, "https://registry.npmjs.org/sql.js/-/sql.js-") {
		fail("missing published sql.js SHA-512 pin")
	}
	digest := must(base64.StdEncoding.DecodeString(strings.TrimPrefix(pin.Integrity, "sha512-")))
	pkg := pinned(pin.Resolved, fmt.Sprintf(".hum/sql.js-%x.tgz", digest), sha512.New(), digest)
	z := must(gzip.NewReader(bytes.NewReader(pkg)))
	defer z.Close()
	r := tar.NewReader(z)
	wanted := map[string]string{"package/LICENSE": "sql-license.txt", "package/AUTHORS": "sql-authors.txt", "package/dist/sql-wasm-browser.wasm": "sql-wasm-browser.wasm", "package/dist/sql-wasm-browser.js": "sqlite.js"}
	seen := map[string]bool{}
	for {
		h, err := r.Next()
		if err == io.EOF {
			break
		}
		check(err)
		target, ok := wanted[h.Name]
		if !ok {
			continue
		}
		if seen[target] || h.Typeflag != tar.TypeReg || h.Size <= 0 || h.Size > 4<<20 {
			fail("invalid sql.js archive member: %s", h.Name)
		}
		seen[target] = true
		data := must(io.ReadAll(r))
		if target == "sqlite.js" {
			data = append(append([]byte("let module;\n"), data...), "\nexport default initSqlJs;\n"...)
		}
		save(dir, target, data)
	}
	if len(seen) != len(wanted) {
		fail("incomplete sql.js browser distribution")
	}
}
func requireLive(pkg, binary string) {
	const frameLimit = 2 << 20
	data := worker(pkg, binary, "\n", 2*frameLimit)
	frames := bytes.Split(data, []byte{'\n'})
	if len(frames) != 3 || len(frames[2]) != 0 || len(frames[0]) >= frameLimit || len(frames[1]) >= frameLimit || !utf8.Valid(data) {
		fail("invalid %s probe frame", pkg)
	}
	first, firstOK := bytes.CutPrefix(frames[0], []byte("ok\t0\t"))
	stale, staleOK := bytes.CutPrefix(frames[1], []byte("stale\t0\t"))
	if !firstOK || !staleOK || !bytes.Equal(first, stale) || bytes.ContainsAny(first, "\t\r\x00") {
		fail("expected live document from %s", pkg)
	}
}
func emulator() []byte {
	var pin struct{ SHA256 string }
	check(json.Unmarshal(read("web/emulator.json"), &pin))
	emu := read("web/emu.wasm")
	if fmt.Sprintf("%x", sha256.Sum256(emu)) != pin.SHA256 {
		fail("bundled elf-in-browser checksum mismatch: web/emu.wasm")
	}
	return emu
}

func demos(output string) {
	emu := emulator()
	for _, demo := range [][2]string{{"counter", "Counter · Hum"}, {"desk", "Release checklist · Hum"}, {"dispatch", "Dispatch · Hum"}} {
		name := demo[0]
		pkg := "examples/" + name
		dir := filepath.Join(output, "try", name)
		mustMkdir(dir)
		copyFile(".", ".hum/bin/"+pkg+"/"+name, filepath.Join(dir, "app.elf"))
		copyFile(".", ".hum/bin/rattle-licenses.tar.gz", filepath.Join(dir, "rattle-licenses.tar.gz"))
		copyFile(".", "LICENSE", filepath.Join(dir, "hum-license.txt"))
		copyFile(".", pkg+"/app.css", filepath.Join(dir, "app.css"))
		// The runtime loads a copy in the browser, but Docker must execute that
		// very copy for the startup probe, including under a private caller mask.
		check(os.Chmod(filepath.Join(dir, "app.elf"), 0755))
		for _, f := range []string{"process.js", "wire.mjs", "elf-license.txt"} {
			copyFile(".", "web/"+f, filepath.Join(dir, f))
		}
		save(dir, "emu.wasm", emu)
		p := page{title: demo[1], css: "./app.css"}
		var body string
		if name == "dispatch" {
			for _, f := range []string{"dispatch.js", "dispatch-worker.js"} {
				copyFile(".", "site/"+f, filepath.Join(dir, f))
			}
			sqlite(dir)
			body = string(read("site/dispatch.html"))
			p.script = "./dispatch.js"
		} else {
			requireLive(pkg, filepath.Join(dir, "app.elf"))
			for _, f := range []string{"hum.js", "local.js", "machine.js"} {
				copyFile(".", "web/"+f, filepath.Join(dir, f))
			}
			p.browser = true
			body = `<p role="status">Starting the app in this tab…</p><noscript>Enable JavaScript and WebAssembly to run this app.</noscript>`
		}
		save(dir, "index.html", []byte(document(p, body)))
	}
}
