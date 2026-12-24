package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"time"

	"hum/cli/keys"
	"hum/edge/identity"
	"hum/edge/objects"
)

type config struct {
	Port        int             `json:"port"`
	BackendPort int             `json:"backendPort"`
	KeyFile     string          `json:"keyFile"`
	ProbeUser   string          `json:"probeUser"`
	Identity    identity.Config `json:"identity"`
	Objects     *objects.Config `json:"objects"`
	TLS         *tlsFiles       `json:"tls,omitempty"`
	Failover    *failoverConfig `json:"failover,omitempty"`
}

func load(path string) (config, error) {
	data, err := keys.Private(path, 65536)
	if err != nil {
		return config{}, err
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	var c config
	// An explicit null must not silently downgrade TLS or disable failover.
	var disk = struct {
		*config
		TLS      json.RawMessage `json:"tls"`
		Failover json.RawMessage `json:"failover"`
	}{config: &c}
	if d.Decode(&disk) != nil || d.Decode(new(any)) != io.EOF || !decodeOption(disk.TLS, &c.TLS) || !decodeOption(disk.Failover, &c.Failover) || c.Port < 1024 || c.Port > 65535 || c.BackendPort < 1 || c.BackendPort > 65535 || c.BackendPort == c.Port {
		return config{}, errors.New("invalid private gateway configuration")
	}
	return c, nil
}

func decodeOption[T any](raw json.RawMessage, dst **T) bool {
	if raw == nil {
		return true
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(dst) == nil && *dst != nil
}

type principal struct{ key, owner string }

func (c config) accounts() (map[string]principal, error) {
	entries, err := keys.Read(c.KeyFile)
	if err != nil {
		return nil, err
	}
	users := make(map[string]principal, len(entries))
	seen := make(map[string]bool, len(entries))
	for _, e := range entries {
		if seen[e.User] {
			return nil, errors.New("the gateway requires one key per user")
		}
		seen[e.User] = true
		// Only interactive principals can be invited, mapped by OIDC, or proxied.
		if slices.Contains(strings.Split(e.Roles, ","), "machine-only") {
			continue
		}
		owner, err := keys.Owner(c.KeyFile, e)
		if err != nil {
			return nil, err
		}
		users[e.User] = principal{e.Key, owner}
	}
	if users[c.ProbeUser].key == "" {
		return nil, errors.New("probeUser must have an interactive native key")
	}
	return users, nil
}

func reload(ctx context.Context, g *gateway, path string, original config) error {
	next, err := load(path)
	if err == nil {
		// Construct what may change, without mutating the startup configuration.
		if original.Failover == nil {
			original.BackendPort = next.BackendPort
		} else if next.Failover != nil {
			pair := *original.Failover
			if next.BackendPort == pair.StandbyPort {
				original.BackendPort, pair.StandbyPort = pair.StandbyPort, original.BackendPort
			}
			pair.Maintenance = next.Failover.Maintenance
			original.Failover = &pair
		}
		if reflect.DeepEqual(original, next) {
			users, e := next.accounts()
			if e == nil && reflect.DeepEqual(g.principals, users) {
				if next.Failover != nil {
					return g.planned(ctx, next.BackendPort, bool(next.Failover.Maintenance))
				}
				return g.switchTo(ctx, next.BackendPort)
			}
		}
	}
	g.rejected()
	return errors.New("reload refused: change only backendPort in manual mode, or reorder the existing failover pair and set its standby maintenance flag")
}

func serve(path string, c config) error {
	lock, err := identity.Reserve(c.Identity.Directory)
	if err != nil {
		return err
	}
	defer lock.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	hup := make(chan os.Signal, 1)
	signal.Notify(hup, syscall.SIGHUP)
	defer signal.Stop(hup)
	status := make(chan os.Signal, 1)
	signal.Notify(status, syscall.SIGUSR1)
	defer signal.Stop(status)
	g, err := newGateway(ctx, c)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", g.host)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: g, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 90 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16384}
	done := make(chan error, 1)
	go func() { done <- g.serveListener(server, listener) }()
	if g.auto != nil {
		stopped := make(chan struct{})
		go func() { defer close(stopped); g.monitor(ctx) }()
		defer func() { cancel(); <-stopped }()
	}
	fmt.Fprintln(os.Stderr, "Listening on", g.origin)
	for {
		select {
		case err := <-done:
			return err
		case <-status:
			// A process-owner diagnostic also works when backend policy checks cannot.
			json.NewEncoder(os.Stderr).Encode(g.snapshot())
		case <-hup:
			if err := reload(ctx, g, path, c); err != nil {
				fmt.Fprintln(os.Stderr, err)
				continue
			}
			m := g.snapshot()
			fmt.Fprintf(os.Stderr, "Backend %d active; %d requests draining.\n", m.Port, m.Draining)
		case <-ctx.Done():
			deadline, stop := context.WithTimeout(context.Background(), 125*time.Second)
			defer stop()
			if err := server.Shutdown(deadline); err != nil {
				return err
			}
			if err := <-done; !errors.Is(err, http.ErrServerClosed) {
				return err
			}
			return nil
		}
	}
}

func run(args []string) error {
	if len(args) == 2 && args[0] == "serve" {
		c, err := load(args[1])
		if err != nil {
			return err
		}
		return serve(args[1], c)
	}
	if len(args) == 3 && args[0] == "invite" {
		c, err := load(args[1])
		if err != nil {
			return err
		}
		users, err := c.accounts()
		if err != nil {
			return err
		}
		if users[args[2]].key == "" {
			return errors.New("provision a native account first")
		}
		code, err := identity.Invite(c.Identity.Directory, users[args[2]].owner)
		if err != nil {
			return err
		}
		_, err = fmt.Println(code)
		return err
	}
	return errors.New("usage: hum-edge serve CONFIG | hum-edge invite CONFIG USER")
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "hum-edge:", err)
		os.Exit(1)
	}
}
