package packages

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"slices"
	"strings"
)

// ErrStatus means status already printed its report, but it is not healthy.
var ErrStatus = errors.New("package status is unhealthy")

type entry struct {
	Name   string  `json:"name,omitempty"`
	State  string  `json:"state"`
	Detail string  `json:"detail,omitempty"`
	Advice string  `json:"advice,omitempty"`
	Source *source `json:"source,omitempty"`
}
type report struct {
	OK      bool    `json:"ok"`
	Entries []entry `json:"entries"`
}

func describe(name string, s source) string {
	pin := ""
	switch s.Type {
	case "catalog":
		pin = "catalog " + s.Version
	case "local":
		pin = "local " + s.Path
	case "github":
		pin = s.Repo + "@" + s.Commit + " " + s.Path
	}
	return name + "\t" + pin + "\t//" + vendor + "/" + name
}
func quoted(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return strings.TrimSuffix(b.String(), "\n")
}
func inspect(proj *os.Root, pins []pin, yield func(entry) error) error {
	v, err := exists(proj, vendor)
	if err != nil {
		return err
	}
	var dir *os.Root
	if v {
		dir, err = openDir(proj, vendor)
		if err != nil {
			return err
		}
		defer dir.Close()
		f, err := dir.Open(".")
		if err != nil {
			return err
		}
		names, err := f.Readdirnames(-1)
		f.Close()
		if err != nil {
			return err
		}
		slices.Sort(names)
		tracked := map[string]bool{}
		for _, p := range pins {
			tracked[p.Name] = true
		}
		for _, name := range names {
			if !tracked[name] {
				if err := yield(entry{Name: name, State: "untracked", Detail: "Untracked entry: " + quoted(path.Join(vendor, name)), Advice: "Review this entry and move it outside hum_packages/ before restoring."}); err != nil {
					return err
				}
			}
		}
	}
	for _, p := range pins {
		e := entry{Name: p.Name, State: "verified", Source: &p.Source}
		base := path.Join(vendor, p.Name)
		present := false
		var err error
		if dir != nil {
			present, err = exists(dir, p.Name)
		}
		if err == nil && !present {
			e.State = "missing"
			e.Detail = "Missing locked package: " + base + "."
			e.Advice = "Run ./hum package restore."
		} else {
			if err == nil {
				err = verifyPackage(dir, p.Name, p, false)
			}
			if err != nil {
				e.State = "altered"
				e.Detail = p.Name + ": " + err.Error()
				e.Advice = "Review the changes. To recover the pin, move " + base + " outside hum_packages/, then run ./hum package restore."
			}
		}
		if err := yield(e); err != nil {
			return err
		}
	}
	return nil
}
func verify(project *os.Root, pins []pin, allowMissing bool) (map[string]bool, error) {
	missing := map[string]bool{}
	err := inspect(project, pins, func(e entry) error {
		if e.State == "missing" && allowMissing {
			missing[e.Name] = true
		} else if e.State != "verified" {
			return errors.New(e.Detail)
		}
		return nil
	})
	return missing, err
}
func status(project *os.Root) report {
	r := report{OK: true, Entries: []entry{}}
	busy, err := exists(project, stage)
	if busy {
		return report{false, []entry{{State: "busy", Detail: stage + " exists.", Advice: "Wait for the active writer; if interrupted, confirm it stopped before moving its staging directory aside."}}}
	}
	if err == nil {
		var pins []pin
		pins, err = parseLock(project)
		if err == nil {
			err = inspect(project, pins, func(e entry) error {
				r.Entries = append(r.Entries, e)
				if e.State != "verified" {
					r.OK = false
				}
				return nil
			})
		}
	}
	if err != nil {
		r.OK = false
		r.Entries = append(r.Entries, entry{State: "invalid", Detail: err.Error(), Advice: "Inspect hum-packages.lock and hum_packages/ against the reviewed project; restore the trusted lock before retrying."})
	}
	return r
}
func printStatus(out io.Writer, r report, asJSON bool) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(r); err != nil {
			return err
		}
	} else if len(r.Entries) == 0 {
		if _, err := fmt.Fprintln(out, "No locked packages."); err != nil {
			return err
		}
	} else {
		for _, e := range r.Entries {
			var line string
			if e.Detail != "" {
				s := quoted(e.Detail)
				line = s[1 : len(s)-1]
			} else {
				line = describe(e.Name, *e.Source)
			}
			if e.Advice != "" {
				line += " " + e.Advice
			}
			if _, err := fmt.Fprintln(out, strings.ToUpper(e.State), line); err != nil {
				return err
			}
		}
	}
	if !r.OK {
		return ErrStatus
	}
	return nil
}
