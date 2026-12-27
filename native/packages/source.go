package packages

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
	"time"
)

var client = http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
	return errors.New("package downloads do not follow redirects")
}}

func download(url string, limit int64) ([]byte, error) {
	resp, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("GitHub returned %d for %s", resp.StatusCode, url)
	}
	if resp.ContentLength > limit {
		return nil, fmt.Errorf("Response exceeds package limits: %s", url)
	}
	return readLimited(resp.Body, limit, url)
}
func sourcePrefix(s source) string {
	if s.Path == "." {
		return "src/"
	}
	return s.Path + "/src/"
}
func githubFiles(s source) ([]string, error) {
	b, err := download("https://api.github.com/repos/"+s.Repo+"/git/trees/"+s.Commit+"?recursive=1", maxBytes)
	if err != nil {
		return nil, err
	}
	var tree struct {
		Truncated *bool `json:"truncated"`
		Tree      []struct {
			Path *string `json:"path"`
			Type string  `json:"type"`
			Mode string  `json:"mode"`
			Size *int64  `json:"size"`
		} `json:"tree"`
	}
	if err := json.Unmarshal(b, &tree); err != nil {
		return nil, err
	}
	if tree.Truncated == nil || *tree.Truncated || tree.Tree == nil {
		return nil, errors.New("GitHub did not return a complete tree.")
	}
	prefix := sourcePrefix(s)
	var files []string
	var bytes int64
	entries := 0
	for _, x := range tree.Tree {
		if x.Path == nil {
			return nil, errors.New("Invalid GitHub tree entry.")
		}
		p, ok := strings.CutPrefix(*x.Path, prefix)
		if !ok {
			continue
		}
		entries++
		if entries > 2*maxFiles {
			return nil, errors.New("Package exceeds source limits.")
		}
		if x.Type == "tree" && x.Mode == "040000" && safePath(p) && moduleDir(p) {
			continue
		}
		if x.Type != "blob" || (x.Mode != "100644" && x.Mode != "100755") || !validModule(p) {
			return nil, fmt.Errorf("Unsupported GitHub source: %s", *x.Path)
		}
		if x.Size == nil || *x.Size < 0 || *x.Size > mib || bytes+*x.Size > maxBytes || len(files) >= maxFiles {
			return nil, errors.New("Package exceeds source limits.")
		}
		bytes += *x.Size
		files = append(files, p)
	}
	slices.Sort(files)
	return files, nil
}

// Materialize writes only into this writer's private directory. For restores,
// the lock is authoritative; a verified GitHub pin needs no mutable tree API.
func materialize(project, staging *os.Root, p pin) (pin, error) {
	s := p.Source
	expected := p.Files
	var src *os.Root
	var files []string
	var err error
	if s.Type == "github" {
		if expected != nil {
			files = slices.Sorted(maps.Keys(expected))
		} else {
			files, err = githubFiles(s)
		}
	} else {
		dir := s.Path
		if s.Type == "catalog" {
			var r release
			r, err = lookup(p.Name, s.Version)
			if err != nil {
				return pin{}, err
			}
			dir = r.dir
			expected = map[string]string{"lib.rt": r.hash}
		}
		src, err = openDirs(project, path.Join(dir, "src"))
		if err == nil {
			defer src.Close()
			files, err = localFiles(src, false)
		}
	}
	if err != nil {
		return pin{}, err
	}
	if !slices.Contains(files, "lib.rt") {
		return pin{}, fmt.Errorf("Missing src/lib.rt: %s", p.Name)
	}
	if expected != nil {
		if err := sameFiles(files, expected, p.Name); err != nil {
			return pin{}, err
		}
	}
	out := path.Join(p.Name, "src")
	hashes := make(map[string]string, len(files))
	total := 0
	for _, file := range files {
		var data []byte
		if src != nil {
			data, err = readRegular(src, file, mib)
		} else {
			data, err = download("https://raw.githubusercontent.com/"+s.Repo+"/"+s.Commit+"/"+sourcePrefix(s)+file, mib)
		}
		if err != nil {
			return pin{}, err
		}
		total += len(data)
		if total > maxBytes {
			return pin{}, errors.New("Package exceeds source limits.")
		}
		h := digest(data)
		if expected != nil && h != expected[file] {
			return pin{}, fmt.Errorf("Integrity mismatch: %s/src/%s", p.Name, file)
		}
		hashes[file] = h
		dest := path.Join(out, file)
		if err := staging.MkdirAll(path.Dir(dest), 0777); err != nil {
			return pin{}, err
		}
		if err := writeNew(staging, dest, data); err != nil {
			return pin{}, err
		}
	}
	if src == nil {
		d, err := openDirs(staging, out)
		if err != nil {
			return pin{}, err
		}
		files, err = localFiles(d, false)
		d.Close()
		if err != nil {
			return pin{}, err
		}
		if err := sameFiles(files, hashes, p.Name); err != nil {
			return pin{}, err
		}
	}
	if err := writeNew(staging, path.Join(p.Name, "BUILD.bazel"), []byte(generatedBuild(p.Name))); err != nil {
		return pin{}, err
	}
	p.Files = hashes
	return p, nil
}
