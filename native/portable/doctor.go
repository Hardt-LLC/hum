package main

import (
	"os"
	"strings"

	"hum/packages"
	"hum/toolchain"
)

// Called only for doctor with --json. The ordinary builder checks live in
// the bundled launcher, never in a script from the caller's project.
func diagnosePreview(args []string) (bool, error) {
	mode := ""
	if len(args) == 2 {
		if args[0] == "--json" {
			mode = args[1]
		} else {
			mode = args[0]
		}
	}
	switch mode {
	case "--offline", "--vm", "--mac", "--mac-native", "--native":
	case "":
		if len(args) == 1 {
			break
		}
		fallthrough
	default:
		return true, writeDiagnosis(os.Stdout, "none", "usage", "Use hum doctor --json with at most one of --offline, --vm, --mac, --mac-native or --native.")
	}

	name := starterName()
	project := previewProject(name)
	plain := unconfigured()
	if mode == "--native" || mode == "" && (!plain || !project) {
		if _, err := os.Lstat("host/native.sh"); err == nil && packages.Verify() != nil {
			return true, writeDiagnosis(os.Stdout, "none", "packages_invalid", "Review locked dependencies privately before building.", "hum", "package", "status", "--json")
		}
		return false, nil
	}
	if mode == "" {
		flag, installed := toolchain.PreviewMode()
		mode = flag
		if !installed && matchesStarter(name, false) {
			mode = "--offline"
		}
	} else if (project || mode == "--offline") && !plain {
		return true, writeDiagnosis(os.Stdout, strings.TrimPrefix(mode, "--"), "configured", "Preview cannot replace a configured build or service. Review its settings with the owner.")
	} else if mode == "--offline" && (!project || !matchesStarter(name, false)) {
		return true, writeDiagnosis(os.Stdout, "offline", "offline_mismatch", "Offline preview requires an unchanged native counter or inbox from this version. Keep edits and run hum doctor --json.", "hum", "doctor", "--json")
	}

	target := strings.TrimPrefix(mode, "--")
	message := "The unchanged starter can run offline with disposable data."
	if mode != "--offline" {
		if project {
			if _, err := checkedSnapshot(name, ""); err != nil {
				return true, writeDiagnosis(os.Stdout, target, "preview_inputs", "Review source files, links, libraries and build rules against the matching starter. Do not switch builders automatically.")
			}
		}
		code, detail := toolchain.PreviewStatus(mode)
		if code == "compiler_missing" {
			return true, writeDiagnosis(os.Stdout, target, code, detail, "hum", "toolchain", "install", mode)
		}
		if code != "ready" || !project {
			return true, writeDiagnosis(os.Stdout, target, code, detail)
		}
		message = detail
	}
	if name == "native-triage" {
		return true, writeDiagnosis(os.Stdout, target, "ready", message, "hum", "preview", mode, "--check")
	}
	return true, writeDiagnosis(os.Stdout, target, "ready", message, "hum", "dev", mode)
}
