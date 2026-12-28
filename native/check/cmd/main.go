// Command check reports a regular project build for source-only installations.
package main

import (
	"os"

	"hum/check"
)

func main() {
	request, ok := check.Parse(os.Args[1:])
	if !ok {
		os.Exit(check.Usage())
	}
	os.Exit(request.Project())
}
