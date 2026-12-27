//go:build cgo

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"hum/sqlite"
)

func run(args []string) (int, error) {
	if len(args) > 0 && args[0] == "preview" {
		if len(args) != 1 {
			return 2, errors.New("usage: hum-sqlite preview")
		}
		if err := sqlite.Preview(os.Stdin, os.Stdout); err != nil {
			return 1, err
		}
		return 0, nil
	}
	if len(args) == 0 || args[0] != "listen" {
		return sqlite.Container(args)
	}
	if len(args) != 1 {
		return 2, errors.New("usage: hum-sqlite listen")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := sqlite.Listen(ctx, os.Getenv("HUM_NATIVE_SQLITE"), os.Getenv("HUM_NATIVE_SQLITE_SOCKET")); err != nil {
		return 1, err
	}
	return 0, nil
}

func main() {
	syscall.Umask(0077)
	code, err := run(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "hum-sqlite:", err)
	}
	os.Exit(code)
}
