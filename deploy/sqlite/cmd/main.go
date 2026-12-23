package main

import (
	"fmt"
	"os"
	"syscall"

	"hum/sqlite"
)

func main() {
	syscall.Umask(0077)
	code, err := sqlite.Container(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "hum-sqlite:", err)
	}
	os.Exit(code)
}
