package main

import (
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const cliVersion = "v0.1.0-alpha.61"

func revision() string {
	rev := os.Getenv("GITHUB_SHA")
	if rev == "" {
		return "local"
	}
	if !regexp.MustCompile(`^[0-9a-f]{40}$`).MatchString(rev) {
		fail("expected a full GitHub commit ID")
	}
	return rev
}

func digest(path string) string {
	f := must(os.Open(path))
	defer f.Close()
	h := sha256.New()
	_, err := io.Copy(h, f)
	check(err)
	return fmt.Sprintf("%x", h.Sum(nil))
}

func buildEnv() []string {
	env := []string{"CGO_ENABLED=0", "GO111MODULE=on", "GOWORK=off", "GOENV=off", "GOTOOLCHAIN=local"}
	for _, key := range []string{"HOME", "PATH", "TMPDIR", "GOCACHE", "GOMODCACHE", "XDG_CACHE_HOME"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

// Build in an empty directory, outside the SQLite-linked Linux runtime module.
func binaries(output, stage, base string, hostOnly bool) {
	command := filepath.Join(stage, "command")
	bundle := filepath.Join(command, "bundle")
	for _, src := range []string{
		"native/portable/main.go", "native/portable/setup.go", "native/portable/build.go",
		"native/portable/upgrade.go", "native/portable/upgrade_history.go",
		"native/cli/new.go", "native/cli/files.go", "native/cli/report.go", "native/cli/upgrade_files.go",
	} {
		copyFile(".", src, filepath.Join(command, filepath.Base(src)))
	}
	for _, manifest := range []string{"host/native.files", "host/preview.files", "site/source.files"} {
		for _, src := range fileList(manifest) {
			switch filepath.Dir(src) {
			case "native/check", "native/packages", "native/preview", "native/toolchain", "native/toolchain/internal/proof", "native/relay":
				if strings.HasSuffix(src, ".go") && !strings.HasSuffix(src, "_test.go") {
					dst := filepath.Join(command, strings.TrimPrefix(src, "native/"))
					mustMkdir(filepath.Dir(dst))
					copyFile(".", src, dst)
				}
			}
		}
	}
	for _, file := range []string{"ci.yml", "native-ci.yml"} {
		copyFile(".", "host/"+file, filepath.Join(bundle, file))
	}
	var manifest strings.Builder
	for _, starter := range must(filepath.Glob(filepath.Join(output, "hum-*.tar.gz"))) {
		name := filepath.Base(starter)
		check(os.Link(starter, filepath.Join(bundle, name)))
		fmt.Fprintf(&manifest, "%s  %s\n", digest(starter), name)
	}
	if hostOnly {
		save(command, "go.mod", []byte("module hum\n\ngo 1.25.0\n"))
	} else {
		bundleStarters(stage, command, bundle)
	}
	rev := revision()
	version := cliVersion + "+" + rev
	save(output, "REVISION", []byte(rev+"\n"))
	targets := []string{"darwin-arm64", "darwin-amd64", "linux-arm64", "linux-amd64"}
	if hostOnly {
		targets = []string{runtime.GOOS + "-" + runtime.GOARCH}
	}
	var pins strings.Builder
	guests := make(map[string]string)
	for _, target := range targets {
		platform, arch, _ := strings.Cut(target, "-")
		if !hostOnly {
			guest := "amd64"
			if target == "darwin-arm64" {
				guest = "arm64"
			}
			if guests[guest] == "" {
				guests[guest] = guestInitrd(stage, guest)
			}
			path := filepath.Join(bundle, "initrd.gz")
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				check(err)
			}
			check(os.Link(guests[guest], path))
		}
		binary := "hum-" + target
		path := must(filepath.Abs(filepath.Join(output, binary)))
		cmd := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags", "-s -w -X main.version="+version, "-o", path, ".")
		cmd.Dir, cmd.Stderr = command, os.Stderr
		cmd.Env = append(buildEnv(), "GOOS="+platform, "GOARCH="+arch, "GOPROXY=off")
		check(cmd.Run())
		// Go ad-hoc signs arm64 but not Intel. On the Mac release host,
		// sign the Intel CLI for Rosetta before pinning its bytes and size.
		if target == "darwin-amd64" && runtime.GOOS == "darwin" && !hostOnly {
			sign := exec.Command("/usr/bin/codesign", "--timestamp=none", "--identifier", "io.github.hardt-llc.hum", "-s", "-", path)
			sign.Stderr = os.Stderr
			check(sign.Run())
		}
		hash := digest(path)
		fmt.Fprintf(&pins, "        %s) expected=%s size=%d ;;\n", target, hash, must(os.Stat(path)).Size())
		fmt.Fprintf(&manifest, "%s  %s\n", hash, binary)
	}
	installer := strings.NewReplacer("@VERSION@", version, "@BASE@", base, "        # @PINS@\n", pins.String()).Replace(string(read("native/portable/install.sh")))
	save(output, "install.sh", []byte(installer))
	fmt.Fprintf(&manifest, "%x  install.sh\n%x  REVISION\n", sha256.Sum256([]byte(installer)), sha256.Sum256([]byte(rev+"\n")))
	save(output, "SHA256SUMS", []byte(manifest.String()))
}

// Local installer tests need only the host binary. Release builds use a
// versioned URL, never a moving latest tag or a draft artifact from a PR.
func standalone(dest string, release bool) {
	if release && revision() == "local" {
		fail("set GITHUB_SHA to the release commit")
	}
	stage := must(os.MkdirTemp(filepath.Dir(dest), ".hum-cli-"))
	defer os.RemoveAll(stage)
	output := filepath.Join(stage, "dist")
	mustMkdir(output)
	archives(output, stage, nil, nil)
	binaries(output, stage, "https://github.com/Hardt-LLC/hum/releases/download/"+cliVersion+"/", !release)
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		fail("expected an unused destination: %s", dest)
	}
	check(os.Rename(output, dest))
}
