package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"

	"hum/cli/keys"
)

func account(args []string) error {
	if len(args) == 2 && args[0] == "list" {
		entries, err := keys.Read(args[1])
		if err != nil {
			return err
		}
		for _, e := range entries {
			fmt.Println(e.User, e.Roles)
		}
		return nil
	}
	if len(args) == 3 && args[0] == "id" {
		entries, err := keys.Read(args[2])
		if err != nil {
			return err
		}
		var id string
		for _, e := range entries {
			if e.User != args[1] {
				continue
			}
			if id != "" {
				return errors.New("expected one key for this account")
			}
			id, err = keys.Owner(args[2], e)
			if err != nil {
				return err
			}
		}
		if id == "" {
			return errors.New("unknown user")
		}
		_, err = fmt.Println(id)
		return err
	}
	usage := errors.New("usage: hum account list FILE | id USER FILE | {add|rotate} USER FILE [--roles LIST] | roles USER FILE --roles LIST | remove USER FILE")
	if len(args) != 3 && (len(args) != 5 || args[3] != "--roles") {
		return usage
	}
	op, user, file := args[0], args[1], args[2]
	switch op {
	case "add", "rotate":
	case "roles":
		if len(args) != 5 {
			return usage
		}
	case "remove":
		if len(args) != 3 {
			return usage
		}
	default:
		return usage
	}
	roles := "-"
	if len(args) == 5 {
		roles = args[4]
	}
	if !keys.Valid(user, roles) {
		return errors.New("invalid user or roles")
	}
	var issued string
	err := keys.Update(file, func(entries []keys.Entry) ([]keys.Entry, error) {
		out, found := entries[:0], false
		var previous keys.Entry
		for _, e := range entries {
			if e.User == user {
				switch op {
				case "add":
					return nil, errors.New("user already exists")
				case "roles":
					e.Roles = roles
				case "rotate":
					if found {
						return nil, errors.New("rotation requires one key for this user; distinct accounts cannot be merged")
					}
					previous = e
					if len(args) == 3 {
						roles = e.Roles
					}
				}
				found = true
				if op != "roles" {
					continue
				}
			}
			out = append(out, e)
		}
		if op != "add" && !found {
			return nil, errors.New("unknown user")
		}
		if op == "add" || op == "rotate" {
			var raw [32]byte
			rand.Read(raw[:])
			issued = hex.EncodeToString(raw[:])
			e := keys.Entry{User: user, Roles: roles, Key: issued}
			if op == "rotate" {
				if err := keys.RotateOwner(file, previous, e); err != nil {
					return nil, err
				}
			}
			out = append(out, e)
		}
		if len(out) == 0 {
			return nil, errors.New("cannot remove the last account")
		}
		return out, nil
	})
	if err != nil {
		return err
	}
	if issued != "" {
		fmt.Println(issued)
	}
	fmt.Fprintln(os.Stderr, "Restart the native listener and any gateway to load the changed account file.")
	return nil
}
