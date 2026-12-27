// Package packages manages pinned Rattle modules in the current project.
package packages

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"regexp"
	"strings"
)

const (
	lockName    = "hum-packages.lock"
	vendor      = "hum_packages"
	stage       = ".hum-package-write"
	mib         = 1 << 20
	maxBytes    = 8 * mib
	maxFiles    = 256
	maxPackages = 64
)

type release struct{ version, dir, hash string }
type listing struct {
	name, summary string
	releases      []release
}

// The first release is the default shown in search, never an implicit pin.
var catalog = []listing{
	{"hum_csv", "Write quoted UTF-8 CSV records with embedded line breaks.", []release{{"0.1.0", "lib/hum_csv", "7a87a8bbfb26da7b62d0e555eda0dffc26dd31636d1366572b64325ede2bc358"}}},
	{"hum_keyset", "Page ascending positive integer IDs with bounded keyset cursors.", []release{{"0.1.0", "lib/hum_keyset", "2eb9bfb9b9b75c73aa66e5e769b30ea2b5c3db69f3074239bce8a7974b885aeb"}}},
	{"hum_selection", "Validate repeated item IDs and return complete results in request order.", []release{{"0.1.0", "lib/hum_selection", "58579a81acd1c8d6e7942c9311ceb8b198d15190ab1b3d6faeaaaecbe7ecceea"}}},
	{"hum_pagination", "Validate offset cursors and page sizes; slice ordered collections.", []release{{"0.1.0", "lib/hum_pagination", "ed703be9da2525d2eacda018273becd0b6cc792ad7aa139cbda83f41f98588f2"}}},
	{"hum_records", "Mount a revision-checked text records API with SQL migrations.", []release{
		{"0.1.0-alpha.11", "lib/hum_records", "feb0a6b51166ce4adef36e06e2d0f344d07403b645736fc7a0427c069049c9d9"},
		{"0.1.0-alpha.10", "lib/hum_records/releases/alpha_10", "f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db"},
	}},
}

func versions(name string) ([]release, error) {
	for _, entry := range catalog {
		if entry.name == name {
			return entry.releases, nil
		}
	}
	return nil, errors.New("Unknown catalog package. Use package search.")
}
func lookup(name, version string) (release, error) {
	v, e := versions(name)
	if e != nil {
		return release{}, e
	}
	for _, r := range v {
		if r.version == version {
			return r, nil
		}
	}
	return release{}, fmt.Errorf("Unknown catalog version. Use package versions %s.", name)
}

type source struct {
	Type    string `json:"type"`
	Version string `json:"version,omitempty"`
	Repo    string `json:"repo,omitempty"`
	Commit  string `json:"commit,omitempty"`
	Path    string `json:"path,omitempty"`
}
type pin struct {
	Name   string            `json:"name"`
	Source source            `json:"source"`
	Files  map[string]string `json:"files"`
}
type manifest struct {
	Version  int   `json:"version"`
	Packages []pin `json:"packages"`
}

var (
	partRE       = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$`)
	reservedRE   = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)`)
	identifierRE = regexp.MustCompile(`^[a-z_][a-z0-9_]*$`)
	nameRE       = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	repoRE       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$`)
	commitRE     = regexp.MustCompile(`^[0-9a-f]{40}$`)
	hashRE       = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func portable(s string) bool {
	return len(s) <= 100 && partRE.MatchString(s) && !strings.HasSuffix(s, ".") && !reservedRE.MatchString(s)
}
func safePath(s string) bool {
	if len(s) > 512 || strings.Count(s, "/") >= 16 {
		return false
	}
	for part := range strings.SplitSeq(s, "/") {
		if !portable(part) {
			return false
		}
	}
	return true
}
func validModule(s string) bool {
	if !safePath(s) || !strings.HasSuffix(s, ".rt") {
		return false
	}
	return moduleDir(strings.TrimSuffix(s, ".rt"))
}
func moduleDir(s string) bool {
	for part := range strings.SplitSeq(s, "/") {
		if !identifierRE.MatchString(part) {
			return false
		}
	}
	return true
}
func (p pin) validate() error {
	n, s := p.Name, p.Source
	if !nameRE.MatchString(n) || !portable(n) || n == "hum" || n == "std" || n == "core" {
		return errors.New("Invalid or reserved package name.")
	}
	if s.Type == "catalog" {
		_, err := lookup(n, s.Version)
		return err
	}
	if s.Path != "." && !safePath(s.Path) {
		return errors.New("Unsafe package source path.")
	}
	if s.Type == "github" {
		if !repoRE.MatchString(s.Repo) || !commitRE.MatchString(s.Commit) {
			return errors.New("Expected GitHub OWNER/REPO and a full lowercase commit SHA.")
		}
		return nil
	}
	first, _, _ := strings.Cut(s.Path, "/")
	if s.Type != "local" || strings.EqualFold(first, vendor) {
		return errors.New("Invalid local snapshot.")
	}
	return nil
}
func digest(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

// Go's default struct decoding accepts differently cased fields and silently
// ignores unexpected fields. A lock is a wire format, not a loose config.
func fields(data []byte, keys ...string) (map[string]json.RawMessage, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	if len(m) == len(keys) {
		ok := true
		for _, k := range keys {
			if _, yes := m[k]; !yes {
				ok = false
				break
			}
		}
		if ok {
			return m, nil
		}
	}
	return nil, errors.New("Invalid package lock fields.")
}
func parseSource(b []byte) (source, error) {
	var s source
	if err := json.Unmarshal(b, &s); err != nil {
		return s, err
	}
	var err error
	switch s.Type {
	case "catalog":
		_, err = fields(b, "type", "version")
	case "github":
		_, err = fields(b, "type", "repo", "commit", "path")
	case "local":
		_, err = fields(b, "type", "path")
	default:
		err = errors.New("Invalid package source.")
	}
	return s, err
}
func parseLock(root *os.Root) ([]pin, error) {
	has, err := exists(root, lockName)
	if err != nil {
		return nil, err
	}
	if !has {
		v, err := exists(root, vendor)
		if err != nil {
			return nil, err
		}
		if v {
			return nil, fmt.Errorf("Found %s without %s.", vendor, lockName)
		}
		return []pin{}, nil
	}
	b, err := readRegular(root, lockName, maxBytes)
	if err != nil {
		return nil, err
	}
	if !json.Valid(b) {
		return nil, fmt.Errorf("Invalid JSON in %s.", lockName)
	}
	m, err := fields(b, "version", "packages")
	if err != nil {
		return nil, err
	}
	var version float64
	var raw []json.RawMessage
	if json.Unmarshal(m["version"], &version) != nil || version != 1 || json.Unmarshal(m["packages"], &raw) != nil || raw == nil || len(raw) > maxPackages {
		return nil, errors.New("Unsupported package lock.")
	}
	result := make([]pin, 0, len(raw))
	seen := map[string]bool{}
	for _, entry := range raw {
		v, err := fields(entry, "name", "source", "files")
		if err != nil {
			return nil, err
		}
		p := pin{}
		if err = json.Unmarshal(v["name"], &p.Name); err != nil {
			return nil, err
		}
		if p.Source, err = parseSource(v["source"]); err != nil {
			return nil, err
		}
		if err = p.validate(); err != nil {
			return nil, err
		}
		if seen[p.Name] {
			return nil, fmt.Errorf("Duplicate locked package: %s", p.Name)
		}
		seen[p.Name] = true
		if err = json.Unmarshal(v["files"], &p.Files); err != nil {
			return nil, err
		}
		if _, ok := p.Files["lib.rt"]; !ok || len(p.Files) > maxFiles {
			return nil, errors.New("Invalid source manifest; expected lib.rt.")
		}
		for path, h := range p.Files {
			if !validModule(path) || !hashRE.MatchString(h) {
				return nil, fmt.Errorf("Invalid locked source entry: %s", path)
			}
		}
		if p.Source.Type == "catalog" {
			r, _ := lookup(p.Name, p.Source.Version)
			if !maps.Equal(p.Files, map[string]string{"lib.rt": r.hash}) {
				return nil, fmt.Errorf("Catalog integrity mismatch: %s/src/lib.rt", p.Name)
			}
		}
		result = append(result, p)
	}
	return result, nil
}
