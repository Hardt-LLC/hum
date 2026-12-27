package main

import (
	"errors"
	"fmt"
	"os"

	"hum/packages"
)

func main() {
	if err := packages.Run(os.Args[1:]); err != nil {
		if !errors.Is(err, packages.ErrStatus) {
			fmt.Fprintln(os.Stderr, "Package error:", err)
		}
		os.Exit(1)
	}
}
