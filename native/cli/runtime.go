package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Use presence, not truthiness: a misspelled or empty security setting must
// never turn an authenticated launch into an anonymous one.
type settings map[string]string

func number(name, value string, max int) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > max || strconv.Itoa(n) != value {
		return 0, fmt.Errorf("%s must be a decimal integer from 1 to %d", name, max)
	}
	return n, nil
}

func parseRuntime(env []string) (settings, error) {
	s := settings{}
	for _, item := range env {
		key, v, _ := strings.Cut(item, "=")
		if !strings.HasPrefix(key, "HUM_") {
			continue
		}
		if !strings.HasPrefix(key, "HUM_NATIVE_") {
			switch key {
			case "HUM_KEYS", "HUM_IDENTITY", "HUM_AUTH_MODE", "HUM_ACCOUNTS", "HUM_MAIL_DIR", "HUM_ORIGIN", "HUM_CORS_ORIGINS", "HUM_REQUESTS_PER_MINUTE", "HUM_SESSION_SECONDS", "HUM_DATABASE", "HUM_READERS", "HUM_WRITERS", "HUM_UPLOAD_DIR", "HUM_S3", "HUM_STATIC_DIR", "HUM_LOG", "HUM_METRICS", "HUM_REDIS", "HUM_REDIS_NAMESPACE", "HUM_JOB_ROLE", "HUM_PAGE_SCRIPT", "HUM_TRUST_TRACEPARENT", "HUM_OTLP_TRACES_URL", "HUM_PRE_DRAIN_MS", "HUM_MIGRATIONS_COMPAT", "HUM_INSTANCE_ID", "HUM_VISITS":
				return nil, fmt.Errorf("%s is a hosted setting, not a native setting", key)
			}
			continue
		}
		name := strings.TrimPrefix(key, "HUM_NATIVE_")
		switch name {
		case "KEYS", "SESSION_TTL", "LOGIN", "RATE_LIMIT", "WORKERS", "SQLITE", "PG_PORT", "PG_POOL", "PG_READERS", "PG_BURST", "TIMING":
		default:
			return nil, fmt.Errorf("unsupported local setting: %s", key)
		}
		if _, ok := s[name]; ok || v == "" {
			return nil, fmt.Errorf("empty or repeated setting: %s", key)
		}
		s[name] = v
	}
	if s["WORKERS"] == "" {
		s["WORKERS"] = "1"
	}
	for _, bound := range []struct {
		name string
		max  int
	}{{"WORKERS", 8}, {"SESSION_TTL", 3600}, {"RATE_LIMIT", 10000}, {"PG_PORT", 65535}, {"PG_POOL", 8}, {"PG_READERS", 7}, {"PG_BURST", 6}, {"LOGIN", 1}, {"TIMING", 1}} {
		if v := s[bound.name]; v != "" {
			if _, err := number("HUM_NATIVE_"+bound.name, v, bound.max); err != nil {
				return nil, err
			}
		}
	}
	if s["KEYS"] == "" && (s["SESSION_TTL"] != "" || s["RATE_LIMIT"] != "") {
		return nil, errors.New("native sessions and rate limits require HUM_NATIVE_KEYS")
	}
	if s["LOGIN"] != "" && s["SESSION_TTL"] == "" {
		return nil, errors.New("native login requires HUM_NATIVE_SESSION_TTL and HUM_NATIVE_KEYS")
	}
	if s["PG_PORT"] != "" && s["SQLITE"] != "" {
		return nil, errors.New("choose SQLite or PostgreSQL, not both")
	}
	if s["PG_PORT"] == "" && (s["PG_POOL"] != "" || s["TIMING"] != "") {
		return nil, errors.New("native pooling and timing require HUM_NATIVE_PG_PORT")
	}
	// The values have been checked above and each of these counts is a single digit.
	if s["PG_POOL"] > s["WORKERS"] || (s["PG_READERS"] != "" && s["PG_READERS"] >= s["PG_POOL"]) || (s["PG_BURST"] != "" && s["PG_BURST"] >= s["PG_READERS"]) {
		return nil, errors.New("expected PG_BURST < PG_READERS < PG_POOL <= WORKERS")
	}
	if keys := s["KEYS"]; keys != "" {
		if err := privatePath(keys, false); err != nil {
			return nil, fmt.Errorf("HUM_NATIVE_KEYS: %w", err)
		}
	}
	if db := s["SQLITE"]; db != "" {
		if err := privatePath(db, true); err != nil {
			return nil, fmt.Errorf("HUM_NATIVE_SQLITE: %w", err)
		}
		if strings.HasPrefix(s["KEYS"], db+"/") {
			return nil, errors.New("keep the key file outside the SQLite directory")
		}
	}
	return s, nil
}

func privatePath(name string, dir bool) error {
	if name == "/" || !filepath.IsAbs(name) || filepath.Clean(name) != name {
		return errors.New("expected a clean absolute path")
	}
	parent, err := physicalDir(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer parent.Close()
	st, err := parent.Lstat(filepath.Base(name))
	if err != nil {
		return err
	}
	stat := st.Sys().(*syscall.Stat_t)
	if stat.Uid != uint32(os.Geteuid()) {
		return errors.New("path must be owned by the invoking user")
	}
	mode := stat.Mode & 07777
	if dir {
		if st.IsDir() && mode == 0700 {
			return nil
		}
		return errors.New("expected a private 0700 directory")
	}
	if !st.Mode().IsRegular() || stat.Nlink != 1 || (mode != 0400 && mode != 0600) || st.Size() < 1 || st.Size() > 16384 {
		return errors.New("expected a private 0400 or 0600 regular file, one link, 1..16384 bytes")
	}
	return nil
}

// Introspection and manifest never open a storage connection. The SQLite
// driver owns the socket and appends --sqlite-socket after these options.
func (s settings) invocation(cmd, arg string) (string, []string, error) {
	var args []string
	switch cmd {
	case "routes":
		flag := "--hum-routes"
		if arg == "--json" {
			flag += "-json"
		}
		return "", []string{flag}, nil
	case "openapi":
		return "", []string{"--hum-openapi"}, nil
	case "migrate":
		args = []string{"--hum-migrate", arg}
		if arg == "manifest" {
			return "", args, nil
		}
		if s["SQLITE"] == "" && s["PG_PORT"] == "" {
			return "", nil, errors.New("choose HUM_NATIVE_SQLITE or HUM_NATIVE_PG_PORT for migrations")
		}
	case "serve":
		args = []string{"--hum-local", arg, s["WORKERS"]}
		if keys := s["KEYS"]; keys != "" {
			args = append(args, "--keys-file", keys)
		}
		if ttl := s["SESSION_TTL"]; ttl != "" {
			args = append(args, "--sessions", ttl)
		}
		if s["LOGIN"] != "" {
			args = append(args, "--login")
		}
		if rate := s["RATE_LIMIT"]; rate != "" {
			args = append(args, "--rate-limit", rate)
		}
		if s["TIMING"] != "" {
			args = append(args, "--timing")
		}
	default:
		return "", nil, errors.New("unknown runtime command")
	}
	if db := s["SQLITE"]; db != "" {
		return db, args, nil
	}
	if port := s["PG_PORT"]; port != "" {
		args = append(args, "--postgres-tcp", "127.0.0.1:"+port)
		if cmd == "serve" && s["PG_POOL"] != "" {
			args = append(args, s["PG_POOL"])
			if v := s["PG_READERS"]; v != "" {
				args = append(args, "--readers", v)
			}
			if v := s["PG_BURST"]; v != "" {
				args = append(args, "--burst", v)
			}
		}
	}
	return "", args, nil
}
