package packages

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

const usage = `Usage: ./hum package search [TEXT]
       ./hum package versions NAME
       ./hum package {install|add|update} NAME EXACT_VERSION
       ./hum package install NAME github OWNER/REPO COMMIT PACKAGE_PATH
       ./hum package install NAME local PROJECT_RELATIVE_PACKAGE_PATH
       ./hum package {list|verify|restore}
       ./hum package status [--json]`

// Run executes a package command with the current directory as project root.
// Catalog snapshots live under the project's lib/ and are never trusted by path:
// each release has a fixed manifest and every byte is verified before use.
func Run(args []string) error { return run(args, os.Stdout) }

// Verify checks the same project tree as the public command without writing
// to a caller's stdout (which may be an application or archive stream).
func Verify() error { return run([]string{"verify"}, io.Discard) }

func run(args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	cmd, args := args[0], args[1:]
	if cmd == "add" {
		cmd = "install"
	}
	var request *pin
	switch cmd {
	case "--help", "help":
		_, err := fmt.Fprintln(out, usage)
		return err
	case "search":
		if len(args) > 1 {
			return errors.New(usage)
		}
		q := ""
		if len(args) > 0 {
			q = strings.ToLower(strings.TrimSpace(args[0]))
		}
		for _, c := range catalog {
			if strings.Contains(strings.ToLower(c.name+" "+c.summary), q) {
				if _, err := fmt.Fprintf(out, "%s\t%s\t%s\n", c.name, c.releases[0].version, c.summary); err != nil {
					return err
				}
			}
		}
		return nil
	case "versions":
		if len(args) != 1 {
			return errors.New(usage)
		}
		r, err := versions(args[0])
		if err != nil {
			return err
		}
		for _, v := range r {
			if _, err := fmt.Fprintln(out, v.version); err != nil {
				return err
			}
		}
		return nil
	case "install", "update":
		var s source
		switch {
		case len(args) == 2:
			s = source{Type: "catalog", Version: args[1]}
		case cmd == "install" && len(args) == 3 && args[1] == "local":
			s = source{Type: "local", Path: args[2]}
		case cmd == "install" && len(args) == 5 && args[1] == "github":
			s = source{Type: "github", Repo: args[2], Commit: args[3], Path: args[4]}
		default:
			return errors.New(usage)
		}
		request = &pin{Name: args[0], Source: s}
		if err := request.validate(); err != nil {
			return err
		}
	case "status":
		if len(args) > 1 || len(args) == 1 && args[0] != "--json" {
			return errors.New(usage)
		}
	case "list", "verify", "restore":
		if len(args) != 0 {
			return errors.New(usage)
		}
	default:
		return errors.New(usage)
	}
	project, err := os.OpenRoot(".")
	if err != nil {
		return err
	}
	defer project.Close()
	switch cmd {
	case "status":
		return printStatus(out, status(project), len(args) > 0)
	case "list", "verify":
		pins, err := parseLock(project)
		if err != nil {
			return err
		}
		if cmd == "verify" {
			if _, err := verify(project, pins, false); err != nil {
				return err
			}
			_, err = fmt.Fprintf(out, "Verified %d package(s).\n", len(pins))
			return err
		}
		for _, p := range pins {
			if _, err := fmt.Fprintln(out, describe(p.Name, p.Source)); err != nil {
				return err
			}
		}
		return nil
	default:
		return install(project, cmd, request, out)
	}
}
