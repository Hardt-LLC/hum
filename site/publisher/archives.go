package main

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

type member struct {
	source, link string
	content      []byte
}
type archiveFiles map[string]member

type archiveKind int

const (
	repositoryArchive archiveKind = iota
	hostedStarter
	nativeStarter
)

func pack(output, root string, kind archiveKind, members archiveFiles) {
	// Keep historical './app/...' paths in starter downloads for tar -xOf.
	prefix := ""
	if kind != repositoryArchive {
		prefix = "./"
	}
	root = must(filepath.EvalSymlinks(root))
	out := must(os.Create(output))
	defer out.Close()
	gz := gzip.NewWriter(out)
	w := tar.NewWriter(gz)
	names := make([]string, 0, len(members))
	for name := range members {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		m := members[name]
		h := &tar.Header{Name: prefix + name, Typeflag: tar.TypeReg, Mode: 0644, Size: int64(len(m.content))}
		if m.content != nil {
			check(w.WriteHeader(h))
			_, err := w.Write(m.content)
			check(err)
			continue
		}
		path, info := input(root, m.source)
		if m.link != "" {
			if info.Mode()&os.ModeSymlink == 0 || must(os.Readlink(path)) != m.link {
				fail("unexpected source link: %s", path)
			}
			h.Typeflag = tar.TypeSymlink
			h.Mode = 0777
			h.Linkname = m.link
			check(w.WriteHeader(h))
			continue
		}
		if !info.Mode().IsRegular() {
			fail("expected regular input: %s", path)
		}
		h.Size = info.Size()
		if info.Mode()&0111 != 0 && (kind != hostedStarter || name == "hum") {
			h.Mode = 0755
		}
		check(w.WriteHeader(h))
		f := must(os.Open(path))
		n, err := io.Copy(w, f)
		closed := f.Close()
		check(err)
		check(closed)
		if n != h.Size {
			fail("file changed during publication: %s", path)
		}
	}
	check(w.Close())
	check(gz.Close())
	check(out.Close())
}

type appSpec struct {
	Archive                      string
	Files, Embed, Tests, Project []string
	Native                       string
}
type starterCatalog struct {
	CLI  []string
	Apps map[string]appSpec
}

func inputSet(names []string) archiveFiles {
	set := make(archiveFiles, len(names))
	for _, name := range names {
		set[name] = member{source: name}
	}
	return set
}
func appFiles(app appSpec) []string {
	return append([]string{"BUILD.bazel", "src/main.rt"}, app.Files...)
}

type object map[string]any

func jsonObject(v any) object {
	o, ok := v.(map[string]any)
	if !ok {
		fail("invalid package lock object")
	}
	return o
}
func jsonContent(v any) member {
	return member{content: append(must(json.MarshalIndent(v, "", "  ")), '\n')}
}
func runtimePins() object {
	var data map[string]any
	check(json.Unmarshal(read("package-lock.json"), &data))
	pkgs := jsonObject(data["packages"])
	project := jsonObject(pkgs[""])
	delete(project, "devDependencies")
	for name, pkg := range pkgs {
		if jsonObject(pkg)["dev"] == true {
			delete(pkgs, name)
		}
	}
	return data
}

// Like writeAdapterPins, include runtime dependencies, never optional peers.
func adapterPins(data object, names ...string) (member, member) {
	pkgs := jsonObject(data["packages"])
	versions := jsonObject(jsonObject(pkgs[""])["dependencies"])
	deps := object{}
	base := object{"name": "hum-adapters", "dependencies": deps}
	pins := object{"": base}
	var include func(string)
	include = func(name string) {
		path := "node_modules/" + name
		if _, ok := pins[path]; ok {
			return
		}
		pkg := jsonObject(pkgs[path])
		if digest, ok := pkg["integrity"].(string); !ok || digest == "" {
			fail("missing runtime pin: %s", name)
		}
		pins[path] = pkg
		for _, key := range []string{"dependencies", "optionalDependencies"} {
			if pkg[key] != nil {
				for dep := range jsonObject(pkg[key]) {
					include(dep)
				}
			}
		}
	}
	for _, name := range names {
		v, ok := versions[name].(string)
		if !ok || v == "" {
			fail("missing adapter version: %s", name)
		}
		deps[name] = v
		include(name)
	}
	lock := jsonContent(object{"name": "hum-adapters", "lockfileVersion": 3, "requires": true, "packages": pins})
	return jsonContent(object{"name": "hum-adapters", "dependencies": deps, "private": true}), lock
}

func archives(output, stage string, assets, chapters []string) {
	var catalog starterCatalog
	check(json.Unmarshal(read("host/starters.json"), &catalog))
	template := append(fileList("host/native.files"), fileList("host/hosted.files")...)
	cli := inputSet(append(append(fileList("host/preview.files"), template...), catalog.CLI...))
	for name, app := range catalog.Apps {
		for _, file := range appFiles(app) {
			path := filepath.Join("examples", name, file)
			cli[path] = member{source: path}
		}
		for _, file := range app.Tests {
			path := filepath.Join("tests", file)
			cli[path] = member{source: path}
		}
		for _, file := range app.Project {
			cli[file] = member{source: file}
		}
	}
	bundle := filepath.Join(stage, "command", "bundle")
	mustMkdir(bundle)
	pack(filepath.Join(bundle, "tools.tar.gz"), ".", repositoryArchive, cli)
	source := inputSet(append(fileList("site/source.files"), assets...))
	for k, v := range cli {
		source[k] = v
	}
	for _, chapter := range chapters {
		name := "site/src/book/" + chapter + ".md"
		source[name] = member{source: name}
	}
	for _, name := range []string{"server", "counter"} {
		file := "site/src/" + name + ".txt"
		source[file] = member{source: file, link: "../../examples/" + name + "/src/main.rt"}
	}
	for name, app := range catalog.Apps {
		for _, embed := range app.Embed {
			file := filepath.Join("examples", name, "src", embed)
			source[file] = member{source: file, link: "../" + embed}
		}
	}
	if chapters != nil {
		pack(filepath.Join(output, "hum.tar.gz"), ".", repositoryArchive, source)
	}
	pins := runtimePins()
	runtime := jsonContent(pins)
	ws, wsLock := adapterPins(pins, "ws")
	pg, pgLock := adapterPins(pins, "pg", "pg-protocol")
	save(bundle, "package.json", pg.content)
	save(bundle, "package-lock.json", pgLock.content)
	for name, app := range catalog.Apps {
		if app.Archive != "" {
			files := inputSet(template)
			files["host/runtime-lock.json"] = runtime
			files["deploy/compose.yaml"] = member{content: []byte(strings.Replace(string(read("deploy/compose.yaml")), "hum-desk:local", "hum-app:local", 1))}
			for _, file := range appFiles(app) {
				src := filepath.Join("examples", name, file)
				m := member{source: src}
				if file == "BUILD.bazel" {
					m = member{content: []byte(strings.Replace(string(read(src)), `name = "`+name+`"`, `name = "app"`, 1))}
				}
				files["app/"+file] = m
			}
			for _, file := range app.Tests {
				src := "tests/" + file
				files[src] = member{source: src}
			}
			for _, file := range app.Project {
				files[file] = cli[file]
			}
			for _, embed := range app.Embed {
				src := filepath.Join("examples", name, "src", embed)
				files["app/src/"+embed] = source[src]
			}
			if name == "relay" {
				files["host/package.json"] = ws
				files["host/package-lock.json"] = wsLock
			}
			pack(filepath.Join(output, "hum-"+app.Archive+".tar.gz"), ".", hostedStarter, files)
		}
		if app.Native != "" {
			archive, args := app.Native, []string{"new", "--native"}
			if archive != "native" {
				args = append(args, "--"+strings.TrimPrefix(archive, "native-"))
			}
			dir := filepath.Join(stage, archive)
			cmd := exec.Command("./hum", append(args, dir)...)
			cmd.Stderr = os.Stderr
			check(cmd.Run())
			// Only the fresh, private output of the native generator is traversed;
			// it never shares a directory with the checkout or a previous starter.
			files := archiveFiles{}
			check(filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
				if err != nil || info.IsDir() {
					return err
				}
				file := must(filepath.Rel(dir, path))
				m := member{source: file}
				for _, embed := range app.Embed {
					if file == "app/src/"+embed {
						m.link = "../" + embed
					}
				}
				files[file] = m
				return nil
			}))
			pack(filepath.Join(output, "hum-"+archive+".tar.gz"), dir, nativeStarter, files)
		}
	}
}
