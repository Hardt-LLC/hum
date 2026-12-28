package proof

import (
	"bytes"
	"regexp"
	"strings"
)

// Do not copy compiler text into the result: arbitrary source, names, paths
// and literals can all occur in an otherwise legitimate diagnostic.
var sourceLocation = regexp.MustCompile(`^-->\s+app/src/(?:[A-Za-z0-9_.-]+/)*([A-Za-z0-9_.-]+\.rt):([1-9][0-9]{0,7})(?::([1-9][0-9]{0,7}))?\s*$`)

type Diagnostic struct {
	line           []byte
	overflow       bool
	kind, location string
	header, done   bool
}

func (d *Diagnostic) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) != 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if len(part) > 4096-len(d.line) {
			d.overflow = true
		}
		if !d.overflow {
			d.line = append(d.line, part...)
		}
		if !newline {
			break
		}
		d.finishLine()
		p = rest
	}
	return n, nil
}

func (d *Diagnostic) finishLine() {
	if !d.overflow && !d.done {
		s := strings.TrimSpace(string(d.line))
		if d.header && (strings.HasPrefix(s, "error:") || strings.HasPrefix(s, "warning:")) {
			// Never pair the first cause with another diagnostic's location.
			d.done = true
		}
		if d.header && d.location == "" && strings.HasPrefix(s, "-->") {
			if m := sourceLocation.FindStringSubmatch(s); m != nil {
				file := "application source"
				switch m[1] {
				case "main.rt", "billing.rt", "pages.rt":
					if strings.Contains(s, "app/src/"+m[1]+":") {
						file = "app/src/" + m[1]
					}
				}
				d.location = " at " + file + ":" + m[2]
				if m[3] != "" {
					d.location += ":" + m[3]
				}
			}
		}
		if !d.header && strings.HasPrefix(s, "error:") {
			d.header = true
			switch {
			case strings.Contains(s, "borrow"), strings.Contains(s, "moved"):
				d.kind = ": ownership error"
			case strings.Contains(s, "proof"), strings.Contains(s, "precondition"), strings.Contains(s, "postcondition"):
				d.kind = ": proof obligation failed"
			case strings.Contains(s, "delimiter"), strings.Contains(s, "never closed"):
				d.kind = ": syntax error"
			case strings.Contains(s, "expected `") && strings.Contains(s, "`, found `"):
				d.kind = ": type mismatch"
			case strings.Contains(s, "type"), strings.Contains(s, "expected"):
				d.kind = ": syntax or type error"
			case strings.Contains(s, "in scope"), strings.Contains(s, "unresolved"):
				d.kind = ": name resolution error"
			}
		}
	}
	d.line = d.line[:0]
	d.overflow = false
}

func (d *Diagnostic) Summary() string {
	d.finishLine()
	return d.kind + d.location
}
