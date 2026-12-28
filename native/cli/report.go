package main

import (
	"encoding/json"
	"errors"
	"io"
	"runtime"
)

var errDiagnosis = errors.New("reported check failure")
var errIncomplete = errors.New("reported incomplete check")

func checkStatus(status int) error {
	switch status {
	case 0:
		return nil
	case 1:
		return errDiagnosis
	default:
		return errIncomplete
	}
}

// Never include a raw tool error, project filename or environment value. A
// suggested command is an argument vector, not shell input or authorization.
func writeDiagnosis(out io.Writer, mode, code, message string, next ...string) error {
	if next == nil {
		next = []string{}
	}
	result := struct {
		SchemaVersion    int      `json:"schemaVersion"`
		OK               bool     `json:"ok"`
		Platform         string   `json:"platform"`
		Mode             string   `json:"mode"`
		Code             string   `json:"code"`
		Message          string   `json:"message"`
		Next             []string `json:"next"`
		RequiresApproval bool     `json:"requiresApproval"`
	}{1, code == "ready", runtime.GOOS + "-" + runtime.GOARCH, mode, code, message, next, code == "compiler_missing"}
	if err := json.NewEncoder(out).Encode(result); err != nil {
		return err
	}
	if code == "usage" {
		return errIncomplete
	}
	if !result.OK {
		return errDiagnosis
	}
	return nil
}
