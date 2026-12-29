package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	"hum/preview"
	"hum/toolchain"
)

// Unlike a checkout, a generated app may have no Git history. Even a clean
// Git tree says nothing about whether its code matches the bundled worker.
func testChanged(args []string) error {
	result := struct {
		SchemaVersion int    `json:"schemaVersion"`
		Scope         string `json:"scope"`
		Mode          string `json:"mode"`
		Code          string `json:"code"`
		Message       string `json:"message"`
		preview.Report
	}{SchemaVersion: 1, Scope: "none", Mode: "none"}
	machine := slices.Contains(args, "--json")
	finish := func(status int, code, message string) error {
		result.Code, result.Message = code, message
		result.OK = code == "passed"
		if machine {
			if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
				return errIncomplete
			}
		} else {
			fmt.Printf("%s (%s): %s\n", result.Scope, result.Mode, message)
			if result.Failed != "" {
				fmt.Println(result.Failed, result.Method, result.Route, result.Reason)
			}
		}
		return checkStatus(status)
	}
	var mode string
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
		return finish(0, "planned", "Would check inbox routes and permissions with temporary accounts and data. No checks ran.")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGHUP, syscall.SIGTERM)
	defer stop()
	app := preview.Starter{Result: &result.Report}
	err := runChecked(ctx, mode, name, "changed", true, false, 0, app, io.Discard)
	if err == nil && ctx.Err() == nil && result.OK {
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
		return finish(1, "failed", "Preview checks failed. Fix the reported cause without bypassing access rules.")
	}
	if errors.Is(err, errSourceAudit) {
		return finish(1, "audit_failed", "The source audit stopped the build. Review ./hum audit --json.")
	}
	if mode != "--offline" {
		if code, detail := toolchain.PreviewStatus(mode); code != "ready" {
			return finish(2, code, detail)
		}
	}
	return finish(1, "failed", "Could not verify the app. Check hum doctor --json and hum check --json with the same compiler.")
}
