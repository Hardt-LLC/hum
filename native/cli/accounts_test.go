package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"hum/cli/keys"
)

func TestAccountRotationPreservesGrantsAndRefusesAlias(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(dir, "keys")
	invoke := func(args ...string) {
		t.Helper()
		if err := account(args); err != nil {
			t.Fatal(err)
		}
	}
	load := func() keys.Entry {
		t.Helper()
		list, err := keys.Read(name)
		if err != nil || len(list) != 1 {
			t.Fatal("lost account", err)
		}
		return list[0]
	}
	invoke("add", "editor", name, "--roles", "admin,operator")
	before := load()
	owner := func() string {
		t.Helper()
		id, err := keys.Owner(name, load())
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	firstOwner := owner()
	invoke("rotate", "editor", name)
	invoke("rotate", "editor", name)
	if owner() != firstOwner {
		t.Fatal("rotation orphaned browser credentials and files")
	}
	after := load()
	if before.Key == after.Key || after.Roles != "admin,operator" || after.User != "editor" {
		t.Fatal("rotation changed grants or kept the key")
	}
	for _, args := range [][]string{{"remove", "editor", name}, {"add", "editor", name}, {"roles", "editor", name, "--roles", "admin,admin"}, {"rotate", "unknown", name}} {
		if account(args) == nil || load() != after {
			t.Fatal("unsafe account edit accepted")
		}
	}
	invoke("add", "guest", name)
	invoke("remove", "guest", name)
	invoke("roles", "editor", name, "--roles", "reader")
	if x := load(); x.Key != after.Key || x.Roles != "reader" {
		t.Fatal("role change altered credential or left stale grants")
	}
	invoke("add", "other", name)
	invoke("remove", "editor", name)
	invoke("add", "editor", name)
	invoke("remove", "other", name)
	if owner() == firstOwner {
		t.Fatal("recreated account inherited a prior enrollment")
	}
	if err := os.Link(name, name+".alias"); err != nil {
		t.Fatal(err)
	}
	if account([]string{"rotate", "editor", name}) == nil {
		t.Fatal("rotated a multiply linked key file")
	}
}

func TestRotationCannotMergeSeparateOwners(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "keys")
	original := "shared - " + strings.Repeat("a", 64) + "\nshared - " + strings.Repeat("b", 64) + "\n"
	if err := os.WriteFile(file, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	for _, options := range [][]string{nil, {"--roles", "ops"}} {
		if account(append([]string{"rotate", "shared", file}, options...)) == nil {
			t.Fatal("rotation would orphan one owner's organizations")
		}
		if data, err := os.ReadFile(file); err != nil || string(data) != original {
			t.Fatal("rejected rotation changed the account file")
		}
	}
}

func TestMalformedAccountFileSurvivesFailedEdit(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(dir, "keys")
	grant := "editor - " + strings.Repeat("a", 64)
	for _, raw := range []string{grant, grant + "\n" + grant + "\n", grant + "\r\n", strings.Replace(grant, " - ", "  - ", 1) + "\n"} {
		if err := os.WriteFile(name, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		if account([]string{"add", "new", name}) == nil {
			t.Fatal("accepted a malformed key file")
		}
		if data, err := os.ReadFile(name); err != nil || string(data) != raw {
			t.Fatal("overwrote malformed file")
		}
	}
}
