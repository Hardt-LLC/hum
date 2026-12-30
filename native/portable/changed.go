package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	"hum/check"
	"hum/preview"
	"hum/toolchain"
)

// Unlike a checkout, a generated app may have no Git history. Even a clean
// Git tree says nothing about whether its code matches the bundled worker.
func testChanged(args []string) error {
	result := struct {
		SchemaVersion int      `json:"schemaVersion"`
		Scope         string   `json:"scope"`
		Mode          string   `json:"mode"`
		Code          string   `json:"code"`
		Message       string   `json:"message"`
		Stage         string   `json:"stage,omitempty"`
		Truncated     bool     `json:"truncated,omitempty"`
		Next          []string `json:"next,omitempty"`
		preview.Report
	}{SchemaVersion: 1, Scope: "none", Mode: "none"}
	machine := slices.Contains(args, "--json")
	var mode string
	finish := func(status int, code, message string) error {
		result.Code, result.Message = code, message
		result.OK = code == "passed"
		if status == 1 && len(result.Findings) != 0 && result.Stage != "access" && result.Stage != "privacy" {
			result.Next = []string{"hum", "test", "changed", "--json"}
			// Keep an explicit target. A sample-only fix may become a source
			// edit, so do not pin an implicitly selected bundled worker.
			if mode != "--offline" || slices.Contains(args, "--offline") {
				result.Next = append(result.Next, mode)
			}
		}
		if machine {
			if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
				return errIncomplete
			}
		} else {
			fmt.Printf("%s (%s): %s\n", result.Scope, result.Mode, message)
			if result.Failed != "" {
				fmt.Println(result.Failed, result.Actor, result.Method, result.Route, result.Reason)
			}
			for _, change := range result.AccessChanges {
				fmt.Printf("%s %s: approved %s, tested %s", change.Method, change.Route, change.Approved, change.Actual)
				if len(change.Added) > 0 {
					fmt.Println("; newly allowed:", strings.Join(change.Added, ", "))
				} else {
					fmt.Println("; no longer allowed:", strings.Join(change.Removed, ", "))
				}
			}
			for _, f := range result.Findings {
				fmt.Printf("[%s] ", f.Code)
				if f.File != "" {
					fmt.Printf("%s ", f.File)
				}
				if f.Line > 0 {
					fmt.Printf("line %d ", f.Line)
				}
				if f.Column > 0 {
					fmt.Printf("column %d ", f.Column)
				}
				fmt.Println(f.Message, f.Fix)
			}
			if len(result.Next) != 0 {
				fmt.Println("After fixing:", strings.Join(result.Next, " "))
			}
		}
		return checkStatus(status)
	}
	var dry, jsonSeen bool
	for _, arg := range args {
		switch {
		case arg == "--plan" && !dry:
			dry = true
		case arg == "--json" && !jsonSeen:
			jsonSeen = true
		case mode == "" && (arg == "--offline" || arg == "--vm" || arg == "--mac" || arg == "--mac-native"):
			mode = arg
		default:
			return finish(2, "usage", "Use hum test changed [--plan] [--json] [--offline | --vm | --mac | --mac-native].")
		}
	}
	name := starterName()
	if !previewProject(name) {
		return finish(2, "preview_required", "Run inside a native counter or inbox. For other projects review ./hum doctor before running ./hum test.")
	}
	if !unconfigured() {
		return finish(2, "configured", "A disposable check cannot replace a configured build or service. Review the settings with the owner.")
	}
	result.Scope = "counter"
	if name == "native-triage" {
		result.Scope = "inbox"
	}
	if mode == "" {
		if matchesStarter(name, false) {
			mode = "--offline"
		} else {
			mode, _ = toolchain.PreviewMode()
		}
	} else if mode == "--offline" && !matchesStarter(name, false) {
		return finish(2, "offline_mismatch", "The project no longer matches the bundled app. Keep edits and run hum doctor --json.")
	}
	result.Mode = strings.TrimPrefix(mode, "--")
	const inputs = "Review files, links, libraries and build rules against the matching starter. No other builder was started."
	if dry {
		if _, err := checkedSnapshot(name, ""); err != nil {
			return finish(2, "preview_inputs", inputs)
		}
		if result.Scope == "counter" {
			return finish(0, "planned", "Would check GET / for HTTP 200. No checks ran.")
		}
		return finish(0, "planned", "Would check inbox access and response privacy with temporary accounts and data. No checks ran.")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	app := preview.Starter{Result: &result.Report}
	log := check.NewLog("app", result.Mode)
	err := runChecked(ctx, mode, name, "changed", true, false, 0, app, log)
	if err == nil && ctx.Err() == nil && result.OK {
		if result.Scope == "inbox" {
			if result.AccessReview != "within_policy" || result.PrivacyReview != "sampled" {
				return finish(2, "check_incomplete", "Missing inbox access or privacy verdict. Stop before publishing.")
			}
			return finish(0, "passed", "Inbox access and sampled response privacy checks passed. No server was opened.")
		}
		return finish(0, "passed", "Fresh preview checks passed. No server was opened.")
	}
	if errors.Is(err, errSourcesChanged) || ctx.Err() != nil {
		result.Report = preview.Report{}
		return finish(2, "sources_changed", "Inputs changed or the check was interrupted. Run again on the current files.")
	}
	if errors.Is(err, errPreviewInputs) {
		return finish(2, "preview_inputs", inputs)
	}
	if result.Failed != "" {
		if len(result.Findings) > 0 {
			switch result.Findings[0].Code {
			case "private_email", "private_note":
				result.Stage = "privacy"
				return finish(1, "private_response", "Stop before publishing. Remove private data from the reported response.")
			case "privacy_unchecked":
				result.Stage = "privacy"
				return finish(2, "privacy_unchecked", "No privacy verdict. Correct the response and check again.")
			case "invalid_access_approval":
				result.Stage = "access"
				return finish(2, "invalid_access_approval", "Stop. Ask the owner to review the independent approval list.")
			case "access_expanded":
				result.Stage = "access"
				return finish(1, "access_expanded", "Stop before publishing. Review the newly allowed roles with the owner.")
			}
		}
		result.Stage = "preview"
		return finish(1, "failed", "Preview checks failed. Fix the reported cause without bypassing access rules.")
	}
	result.Stage, result.Findings, result.Truncated = log.Failure()
	if errors.Is(err, errSourceAudit) {
		if len(result.Findings) == 0 {
			return finish(2, "audit_incomplete", "The source audit could not finish. Review the project inputs before compiling.")
		}
		return finish(1, "audit_failed", "The source audit stopped the build.")
	}
	if len(result.Findings) != 0 {
		return finish(1, "failed", "Compilation failed. No preview checks ran.")
	}
	if mode != "--offline" {
		if code, detail := toolchain.PreviewStatus(mode); code != "ready" {
			return finish(2, code, detail)
		}
	}
	return finish(2, "check_incomplete", "No usable verdict. Run hum doctor --json with the same target. Do not switch builders automatically.")
}
