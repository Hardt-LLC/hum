// Package proof defines the same four checked Rattle actions for each host.
package proof

import (
	"encoding/json"
	"errors"
	"io/fs"
	"slices"
	"strconv"
	"strings"
)

const (
	Bin      = "bazel-out/k8-fastbuild/bin"
	Compiler = Bin + "/external/rattle+/rattle"
	AppOut   = Bin + "/app"
	MaxPlan  = 1 << 20
)

var trees = [...]string{"external", Bin + "/external", Bin + "/lib/hum", "lib/hum", "licenses"}

func Allowed(name string, dir, source bool) bool {
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	under := func(tree string) bool {
		return strings.HasPrefix(name, tree+"/") || dir && (name == tree || strings.HasPrefix(tree, name+"/"))
	}
	if source {
		return under("app/src") || !dir && name == "hum.o3"
	}
	if !dir && (name == "plan.json" || name == "library.sha256") {
		return true
	}
	for _, tree := range trees {
		if under(tree) {
			return true
		}
	}
	return false
}

var Stages = [...]struct {
	Label, Verb, Product string
}{
	{"bodies", "bodies", "app.rtb"},
	{"test theorem", "theorem", "app.tests.theorem"},
	{"application theorem", "theorem", "app.theorem"},
	{"verdict", "verdict", "app.verdict"},
}

var invalidPlan = errors.New("invalid proof plan")

// The host pins the complete kit. Still restrict its entry points, option
// vocabulary, and outputs: no shell, test executable or unproved variant.
func Parse(data []byte, optimize bool) ([][]string, error) {
	var commands [][]string
	if err := json.Unmarshal(data, &commands); err != nil || len(commands) != len(Stages) {
		return nil, invalidPlan
	}
	for i, stage := range Stages {
		args := commands[i]
		if len(args) < 2 || args[0] != Compiler || args[1] != stage.Verb {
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
				if stage.Verb != "theorem" {
					return nil, invalidPlan
				}
				continue
			}
			if !strings.HasPrefix(opt, "-") {
				switch {
				case opt == "app/src/main.rt" && stage.Verb != "verdict":
					source = true
				case opt == AppOut+"/app.theorem" && stage.Verb == "verdict":
					proof = true
				case stage.Verb == "verdict" && Allowed(opt, false, false):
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
				if output || v != AppOut+"/"+stage.Product {
					return nil, invalidPlan
				}
				output = true
			case "--export-output":
				if export || i != 0 || v != AppOut+"/app.rtg" {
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
				if opt == "--bodies" && i == 3 && v == AppOut+"/app.rtb" {
					bodies = true
				} else if !Allowed(v, false, false) {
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
