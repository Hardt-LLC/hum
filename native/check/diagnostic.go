package check

import (
	"bytes"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Tool output can contain the entire environment or arbitrary source. Bound
// both partial lines and the result, ignore excerpts and never open a path
// reported by a tool. A compiler diagnostic takes priority over Bazel context.
type Log struct {
	result         report
	line           []byte
	overflow       bool
	isolated       bool
	pending, build Finding
}

func NewLog(pkg, mode string) *Log {
	return &Log{result: report{Package: pkg, Mode: mode}, isolated: mode == "vm" || mode == "mac" || mode == "mac-native"}
}

func (l *Log) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) != 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if len(part) > 4096-len(l.line) {
			l.overflow = true
		}
		if !l.overflow {
			l.line = append(l.line, part...)
		}
		if !newline {
			break
		}
		l.endLine()
		p = rest
	}
	return n, nil
}

const coord = `:([1-9][0-9]{0,7})(?::([1-9][0-9]{0,7}))?`

var (
	ansi     = regexp.MustCompile(`\x1b\[[0-9;]*m`)
	location = regexp.MustCompile(`^(?:\./|/workspace/|/[^\r\n]*/execroot/(?:_main|hum)/)?((?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)+(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:rt|rs|antt|bzl)|BUILD(?:\.bazel)?))` + coord + `$`)
	// The VM returns a small summary, not compiler stderr. Accept only the
	// proof protocol's known stages, diagnoses and public starter filenames.
	summary = regexp.MustCompile(`^(?:hum: )?Rattle compiler: (bodies|test theorem|application theorem|verdict) \(exit(?: status)? [0-9]+\)(?:: (syntax or type error|type mismatch|ownership error|proof obligation failed|syntax error|name resolution error))?(?: at (app/src/(?:main|pages|billing)\.rt|application source)` + coord + `)?$`)
	audit   = regexp.MustCompile(`^(app/src/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.rt):([1-9][0-9]{0,7}) \[(hardcoded-credential|sensitive-log|encoded-response|request-echo|wildcard-select|triage-guard|triage-owner|triage-scope)\] `)
)

func (f *Finding) position(coords []string) {
	if coords[0] != "application source" {
		f.File = coords[0]
	}
	f.Line, _ = strconv.Atoi(coords[1])
	f.Column, _ = strconv.Atoi(coords[2])
}

func (l *Log) add(f Finding) {
	if f.Code == "" || slices.Contains(l.result.Findings, f) {
		return
	}
	if len(l.result.Findings) == 8 {
		l.result.Truncated = true
		return
	}
	l.result.Findings = append(l.result.Findings, f)
}

func (l *Log) preview(line string) {
	if m := summary.FindStringSubmatch(line); m != nil {
		l.result.Stage = strings.ReplaceAll(m[1], " ", "_")
		f := compilerFinding(m[2])
		f.position(m[3:])
		l.add(f)
	} else if m := audit.FindStringSubmatch(line); m != nil {
		l.result.Stage = "audit"
		f := auditFinding(m[3])
		// As with the proof worker, only disclose public starter filenames.
		switch m[1] {
		case "app/src/main.rt", "app/src/billing.rt", "app/src/pages.rt":
			f.File = m[1]
		}
		f.Line, _ = strconv.Atoi(m[2])
		l.add(f)
	}
}

func (l *Log) endLine() {
	if !l.overflow && len(l.line) != 0 {
		line := strings.TrimSpace(string(l.line))
		if l.isolated {
			l.preview(line)
		} else {
			if strings.ContainsRune(line, '\x1b') {
				line = ansi.ReplaceAllString(line, "")
			}
			l.regular(line)
		}
	}
	l.line, l.overflow = l.line[:0], false
}

func (l *Log) regular(line string) {
	const macro = "note: in the macro call at "
	switch {
	case l.result.Mode == "none" && strings.HasPrefix(line, "Build mode: "):
		switch {
		case strings.HasPrefix(line, "Build mode: Docker "):
			l.result.Mode = "docker"
		case strings.HasPrefix(line, "Build mode: isolated Linux."):
			l.result.Mode = "sandbox"
		case strings.HasPrefix(line, "Build mode: local Linux "):
			l.result.Mode = "local"
		}
	case strings.HasPrefix(line, "error:"):
		l.add(l.pending)
		l.result.Stage = "compiler"
		l.pending = compilerFinding(strings.TrimSpace(line[6:]))
	case strings.HasPrefix(line, "warning:"), strings.HasPrefix(line, "error["):
		l.add(l.pending)
		l.pending = Finding{}
	case strings.HasPrefix(line, "-->") && l.pending.File == "", strings.HasPrefix(line, macro):
		if l.pending.Code == "" {
			return
		}
		text := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(line, "-->"), macro))
		if m := location.FindStringSubmatch(text); m != nil {
			if strings.HasPrefix(m[1], l.result.Package+"/src/") || l.pending.File == "" && strings.HasPrefix(m[1], "lib/") {
				l.pending.position(m[1:])
			}
		}
	case strings.HasPrefix(line, "FAIL: //"), strings.Contains(line, "//lib/hum:hum_test ") && strings.Contains(line, "FAILED"):
		l.build = Finding{Code: "test_failed", Message: "A library test failed.", Fix: "Review the failing test privately and correct the regression. Keep the assertion enabled."}
	case strings.HasPrefix(line, "ERROR:") && l.build.Code == "":
		site, _, _ := strings.Cut(strings.TrimSpace(line[6:]), ": ")
		if m := location.FindStringSubmatch(site); m != nil && (strings.HasPrefix(m[1], l.result.Package+"/") || strings.HasPrefix(m[1], "lib/")) {
			l.build = Finding{Code: "build_rule", Message: "Bazel could not build this target.", Fix: "Check the target, source files and dependencies in the build rule."}
			l.build.position(m[1:])
		} else if strings.Contains(line, "no such target") {
			l.build = Finding{Code: "target_missing", File: l.result.Package + "/BUILD.bazel", Message: "The requested target is missing.", Fix: "Check the package name and its rattle_binary declaration."}
		}
	}
}

// First also supplies the local dev error page with the same redacted hint.
func (l *Log) First() Finding {
	l.endLine()
	l.add(l.pending)
	if len(l.result.Findings) != 0 {
		return l.result.Findings[0]
	}
	return l.build
}

// Failure returns the bounded, redacted findings from a failed build without
// writing a second JSON document. No finding means no actionable verdict.
func (l *Log) Failure() (stage string, findings []Finding, truncated bool) {
	first := l.First()
	r := &l.result
	if first.Code != "" && len(r.Findings) == 0 {
		r.Stage = "build"
		if first.Code == "test_failed" {
			r.Stage = "test"
		}
		l.add(first)
	}
	return r.Stage, r.Findings, r.Truncated
}

func (l *Log) Finish(err error, fresh bool) int {
	return l.finish(os.Stdout, err, "hum", fresh)
}

func (l *Log) finish(out io.Writer, err error, command string, fresh bool) int {
	r := &l.result
	if err == nil {
		r.Stage = "test"
		if l.isolated {
			r.Stage = "verdict"
		}
		r.Findings, r.Truncated = nil, false
		return r.write(out, 0)
	}
	if _, findings, _ := l.Failure(); len(findings) == 0 {
		r.Stage = "setup"
		l.add(Finding{Code: "check_incomplete", Message: "The build stopped without a usable diagnostic.", Fix: "Check hum doctor --json, dependencies and workspace permissions. Do not switch builders automatically."})
		return r.write(out, 2)
	}
	// Never put text parsed from a diagnostic in a command. Package and
	// compiler selection come from the validated invocation, not a finding.
	r.Next = []string{command, "check", r.Package, "--json"}
	if l.isolated {
		r.Next = append(r.Next, "--"+r.Mode)
		if fresh {
			r.Next = append(r.Next, "--fresh")
		}
	}
	return r.write(out, 1)
}
