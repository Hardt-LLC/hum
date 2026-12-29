// Command changed selects local checks in a trusted Hum framework checkout.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"slices"
	"strings"
	"syscall"
)

type step struct {
	Command []string `json:"command"`
	Status  string   `json:"status"`
}

type result struct {
	SchemaVersion int    `json:"schemaVersion"`
	OK            bool   `json:"ok"`
	Code          string `json:"code"`
	Message       string `json:"message"`
	Scope         string `json:"scope"`
	Changes       int    `json:"changes"`
	Steps         []step `json:"steps"`
}

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, out, log io.Writer) int {
	r := result{SchemaVersion: 1, Scope: "none", Steps: []step{}}
	machine := slices.Contains(args, "--json")
	finish := func(status int, code, message string) int {
		r.OK, r.Code, r.Message = code == "passed", code, message
		if machine {
			if json.NewEncoder(out).Encode(r) != nil {
				return 2
			}
		} else {
			fmt.Fprintln(out, message)
		}
		return status
	}
	var dry, allowFull, jsonSeen bool
	for _, arg := range args {
		switch {
		case arg == "--plan" && !dry:
			dry = true
		case arg == "--allow-full" && !allowFull:
			allowFull = true
		case arg == "--json" && !jsonSeen:
			jsonSeen = true
		default:
			return finish(2, "usage", "Use ./hum test changed [--plan] [--json] [--allow-full].")
		}
	}
	paths, err := changedPaths()
	if err != nil {
		return finish(2, "git_unavailable", "Cannot determine changes. Check Git, the checkout root and unresolved conflicts.")
	}
	r.Changes = len(paths)
	if len(paths) == 0 {
		return finish(0, "no_changes", "No uncommitted changes. No checks ran.")
	}
	full, commands := plan(paths)
	r.Scope = "focused"
	if full {
		r.Scope = "full"
	}
	for _, command := range commands {
		r.Steps = append(r.Steps, step{command, "pending"})
	}
	if !machine {
		fmt.Fprintf(out, "%s: %d changed paths\n", r.Scope, len(paths))
		for _, cmd := range commands {
			fmt.Fprintln(out, " ", strings.Join(cmd, " "))
		}
	}
	if dry {
		return finish(0, "planned", "Plan only. No checks ran.")
	}
	if full && !allowFull {
		return finish(2, "full_required", "Shared or unrecognized changes need the full checkout checks. Review prerequisites before running ./hum test changed --allow-full.")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	// Optional integration settings may point to live services. Never let a
	// scope decision opt into them or redirect a build to a watch candidate.
	env := slices.DeleteFunc(os.Environ(), func(s string) bool {
		return strings.HasPrefix(s, "HUM_TEST_") || strings.HasPrefix(s, "HUM_CANDIDATE=") || strings.HasPrefix(s, "HUM_WATCH_DIR=")
	})
	for i, argv := range commands {
		cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
		cmd.Env = env
		if !machine {
			cmd.Stdout, cmd.Stderr = out, log
		}
		if err := cmd.Run(); err != nil {
			r.Steps[i].Status = "failed"
			if ctx.Err() != nil || cmd.ProcessState == nil {
				return finish(2, "incomplete", "A check could not start or was interrupted. Check its prerequisites.")
			}
			return finish(1, "failed", "A check failed. Run the failed command directly for details.")
		}
		r.Steps[i].Status = "passed"
	}
	return finish(0, "passed", "Selected local checks passed.")
}
