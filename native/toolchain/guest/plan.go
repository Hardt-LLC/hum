package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"slices"
	"strconv"
	"strings"
)

var stages = [...]struct {
	label, verb, product string
}{
	{"bodies", "bodies", "app.rtb"},
	{"test theorem", "theorem", "app.tests.theorem"},
	{"application theorem", "theorem", "app.theorem"},
	{"verdict", "verdict", "app.verdict"},
}

var invalidPlan = errors.New("invalid proof plan")

// The host pins the complete kit. Still restrict its entry points, option
// vocabulary, and outputs: no shell, test executable or unproved variant.
func parsePlan(data []byte, optimize bool) ([][]string, error) {
	var commands [][]string
	if err := json.Unmarshal(data, &commands); err != nil || len(commands) != len(stages) {
		return nil, invalidPlan
	}
	for i, stage := range stages {
		args := commands[i]
		if len(args) < 2 || args[0] != compiler || args[1] != stage.verb {
			return nil, invalidPlan
		}
		var crate, output, export, tests, source, bodies, proof bool
		for j := 2; j < len(args); j++ {
			opt := args[j]
			switch opt {
			case "--tests":
				if tests || i != 1 {
					return nil, invalidPlan
				}
				tests = true
				continue
			case "--untracked":
				if stage.verb != "theorem" {
					return nil, invalidPlan
				}
				continue
			}
			if !strings.HasPrefix(opt, "-") {
				switch {
				case opt == "app/src/main.rt" && stage.verb != "verdict":
					source = true
				case opt == appOut+"/app.theorem" && stage.verb == "verdict":
					proof = true
				case stage.verb == "verdict" && allowedEntry(opt, false, false):
				default:
					return nil, invalidPlan
				}
				continue
			}
			j++
			if j == len(args) {
				return nil, invalidPlan
			}
			v := args[j]
			switch opt {
			case "--output":
				if output || v != appOut+"/"+stage.product {
					return nil, invalidPlan
				}
				output = true
			case "--export-output":
				if export || i != 0 || v != appOut+"/app.rtg" {
					return nil, invalidPlan
				}
				export = true
			case "--crate-name":
				if crate || v != "app" {
					return nil, invalidPlan
				}
				crate = true
			case "--threads":
				n, err := strconv.ParseUint(v, 10, 32)
				if err != nil || n == 0 {
					return nil, invalidPlan
				}
			case "--logic":
				_, dir, ok := strings.Cut(v, "=")
				if !ok || !fs.ValidPath(dir) || !strings.HasPrefix(dir, "external/") || strings.ContainsRune(v, 0) {
					return nil, invalidPlan
				}
			case "--bodies", "--logic-hashes", "--checked-logic", "--codegen-interface", "--interface", "--contracts":
				if opt == "--bodies" && i == 3 && v == appOut+"/app.rtb" {
					bodies = true
				} else if !allowedEntry(v, false, false) {
					return nil, invalidPlan
				}
			default:
				return nil, invalidPlan
			}
		}
		if !crate || !output || tests != (i == 1) || export != (i == 0) || source != (i != 3) || (i == 3 && !(bodies && proof)) {
			return nil, invalidPlan
		}
	}
	if optimize {
		commands[3] = slices.Insert(commands[3], 2, "-O3")
	}
	return commands, nil
}
