// Package check turns a single Hum build into an agent-readable result. The
// process status, not a log message or the presence of an old app, is decisive.
package check

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

type Finding struct {
	Code    string `json:"code"`
	File    string `json:"file,omitempty"`
	Line    int    `json:"line,omitempty"`
	Column  int    `json:"column,omitempty"`
	Message string `json:"message"`
	Fix     string `json:"fix"`
}

type report struct {
	SchemaVersion int       `json:"schemaVersion"`
	OK            bool      `json:"ok"`
	Package       string    `json:"package,omitempty"`
	Mode          string    `json:"mode"`
	Stage         string    `json:"stage"`
	Findings      []Finding `json:"findings"`
	Truncated     bool      `json:"truncated,omitempty"`
	Next          []string  `json:"next,omitempty"`
}

func (r report) write(out io.Writer, status int) int {
	r.SchemaVersion, r.OK = 1, status == 0
	if r.Findings == nil {
		r.Findings = []Finding{}
	}
	if json.NewEncoder(out).Encode(r) != nil {
		return 2
	}
	return status
}

// Blocked is reserved for checks that never established a compiler verdict.
func Blocked(pkg, mode, code, message, fix string) int {
	return report{Package: pkg, Mode: mode, Stage: "setup", Findings: []Finding{{Code: code, Message: message, Fix: fix}}}.write(os.Stdout, 2)
}

func Usage() int {
	return Blocked("", "none", "usage", "Invalid check options.", "Use hum check [package] --json. For an installed preview kit choose one target and optionally --fresh.")
}

type Request struct {
	Package string
	Target  string
	Fresh   bool
}

var packageName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*(/[a-zA-Z_][a-zA-Z0-9_]*)*$`)

func Requested(args []string) bool {
	return len(args) > 1 && args[0] == "check" && slices.Contains(args[1:], "--json")
}

func Parse(args []string) (Request, bool) {
	var r Request
	jsonFlag := false
	for _, arg := range args {
		switch {
		case !jsonFlag && arg == "--json":
			jsonFlag = true
		case !r.Fresh && arg == "--fresh":
			r.Fresh = true
		case r.Target == "" && (arg == "--vm" || arg == "--mac" || arg == "--mac-native"):
			r.Target = arg
		case r.Package == "" && packageName.MatchString(arg):
			r.Package = arg
		default:
			return Request{}, false
		}
	}
	return r, jsonFlag
}

// Project uses the existing trusted launcher and its normal test, verdict and
// publication checks. Never forward --json or let a watch probe start an app.
func (r Request) Project() int {
	if r.Target != "" || r.Fresh {
		return Blocked(r.Package, "none", "preview_required", "The requested mode needs a preview compiler.", "Run the installed CLI in an unconfigured native counter or inbox.")
	}
	if r.Package == "" {
		r.Package = "app"
		if _, err := os.Stat("host/new.mjs"); err == nil {
			r.Package = "examples/native"
		}
	}
	if st, err := os.Lstat("hum"); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return Blocked(r.Package, "none", "project_required", "No regular project launcher was found.", "Run inside the root of a trusted Hum project.")
	}
	cmd := exec.Command("./hum", "check", r.Package)
	cmd.Env = slices.DeleteFunc(cmd.Environ(), func(v string) bool {
		return strings.HasPrefix(v, "HUM_WATCH_DIR=") || strings.HasPrefix(v, "HUM_CANDIDATE=")
	})
	// Let the launcher resolve the builder, including its managed Linux slot.
	log := NewLog(r.Package, "none")
	cmd.Stdout, cmd.Stderr = log, log
	cmd.WaitDelay = 2 * time.Second
	return log.finish(os.Stdout, cmd.Run(), "./hum", false)
}
