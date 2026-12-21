// The native client trusts only its private socket. pgconn authenticates one
// verified upstream per local session; no query decoding, pooling or replay.
package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/url"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

const socket = "/pg/.s.PGSQL.5432"
const timeout = 5 * time.Second
const nativeOptions = "-c search_path=public -c standard_conforming_strings=on -c statement_timeout=5000 -c lock_timeout=2000"

func configure() (*pgconn.Config, error) {
	// The launcher passes only non-secret settings, never an operator-supplied DSN.
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(os.Getenv("HUM_PG_HOST"), os.Getenv("HUM_PG_PORT")),
		User: url.User(os.Getenv("HUM_PG_USER")), Path: "/" + os.Getenv("HUM_PG_DATABASE"),
		RawQuery: "sslmode=verify-full&sslrootcert=/run/ca.crt&require_auth=scram-sha-256&channel_binding=require"}
	cfg, err := pgconn.ParseConfig(u.String())
	if err != nil || cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify || len(cfg.Fallbacks) != 0 {
		return nil, errors.New("invalid upstream TLS configuration or CA")
	}
	f, err := os.Open("/run/password")
	if err != nil {
		return nil, errors.New("cannot read mounted password")
	}
	defer f.Close()
	password, err := io.ReadAll(io.LimitReader(f, 4098))
	password = bytes.TrimSuffix(password, []byte("\n"))
	if err != nil || len(password) == 0 || len(password) > 4096 || bytes.ContainsAny(password, "\r\n\x00") {
		return nil, errors.New("password must contain one nonempty line (at most 4096 bytes)")
	}
	cfg.Password = string(password)
	cfg.RuntimeParams = map[string]string{"client_encoding": "UTF8", "application_name": "hum-native", "options": nativeOptions}
	cfg.MaxProtocolMessageBodyLen = 262144
	return cfg, nil
}

// Consume exactly the bounded startup frame, leaving even a pipelined query in the socket.
// Reject client-controlled settings rather than ignoring them or passing them to migrations.
func startup(c net.Conn, cfg *pgconn.Config) *pgconn.Config {
	var length [4]byte
	if _, err := io.ReadFull(c, length[:]); err != nil {
		return nil
	}
	n := binary.BigEndian.Uint32(length[:])
	if n < 8 || n > 1024 {
		return nil
	}
	body := make([]byte, n-4)
	var start pgproto3.StartupMessage
	if _, err := io.ReadFull(c, body); err != nil || start.Decode(body) != nil || start.ProtocolVersion != pgproto3.ProtocolVersion30 {
		return nil
	}
	p := start.Parameters
	if len(p) != len(cfg.RuntimeParams)+2 || p["user"] != cfg.User || p["database"] != cfg.Database {
		return nil
	}
	// One immutable default config is shared by every local socket. Only
	// the two reserved pool names can override its application label.
	switch name := p["application_name"]; name {
	case "hum-native-reader", "hum-native-writer":
		cfg = cfg.Copy()
		cfg.RuntimeParams["application_name"] = name
	}
	for k, v := range cfg.RuntimeParams {
		if p[k] != v {
			return nil
		}
	}
	return cfg
}

func connect(cfg *pgconn.Config) (*pgconn.HijackedConn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	pg, err := pgconn.ConnectConfig(ctx, cfg)
	if err != nil {
		// Do not print pgconn errors: server-controlled text or connection details may be sensitive.
		return nil, errors.New("upstream connection refused: check hostname, CA, network and SCRAM credentials")
	}
	if err = pg.SyncConn(ctx); err == nil {
		var upstream *pgconn.HijackedConn
		if upstream, err = pg.Hijack(); err == nil {
			return upstream, nil
		}
	}
	pg.Close(ctx)
	return nil, errors.New("cannot synchronize upstream session")
}

func serve(local net.Conn, cfg *pgconn.Config) {
	defer local.Close()
	local.SetDeadline(time.Now().Add(timeout))
	cfg = startup(local, cfg)
	if cfg == nil {
		return
	}
	remote, err := connect(cfg)
	if err != nil {
		log.Print(err)
		return
	}
	defer remote.Conn.Close()
	backend := pgproto3.NewBackend(local, local)
	backend.Send(&pgproto3.AuthenticationOk{})
	for k, v := range remote.ParameterStatuses {
		backend.Send(&pgproto3.ParameterStatus{Name: k, Value: v})
	}
	backend.Send(&pgproto3.ReadyForQuery{TxStatus: remote.TxStatus})
	if backend.Flush() != nil {
		return
	}
	local.SetDeadline(time.Time{})
	// The first EOF/error in either direction closes both transports. An in-flight
	// COMMIT is never acknowledged locally or replayed on another connection.
	go func() {
		io.Copy(remote.Conn, local)
		remote.Conn.Close()
	}()
	io.Copy(local, remote.Conn)
}

func run() error {
	cfg, err := configure()
	if err != nil {
		return err
	}
	// Do not advertise a socket until a real verified login succeeds.
	probe, err := connect(cfg)
	if err != nil {
		return err
	}
	probe.Conn.Close()
	// Only this container has write access to this per-instance volume. SIGKILL or
	// docker restart can leave a socket inode even though the old process is gone.
	if err := os.Remove(socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	if err = os.Chmod(socket, 0600); err != nil {
		return err
	}
	slots := make(chan struct{}, 8) // At most one session per native worker.
	for {
		local, err := listener.Accept()
		if err != nil {
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots }()
				serve(local, cfg)
			}()
		default:
			local.Close()
		}
	}
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "wait" {
		for deadline := time.Now().Add(2 * timeout); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
			if c, err := net.DialTimeout("unix", socket, time.Second); err == nil {
				c.Close()
				return
			}
		}
		log.Fatal("local socket not ready")
	}
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: pg-tunnel [wait]")
		os.Exit(2)
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
