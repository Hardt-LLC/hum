// The native client trusts only its private socket. pgconn authenticates one
// verified upstream per local session; no query decoding, pooling or replay.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

const socket = "/pg/.s.PGSQL.5432"
const timeout = 5 * time.Second
const nativeOptions = "-c search_path=public -c standard_conforming_strings=on -c statement_timeout=5000 -c lock_timeout=2000"

var dnsLabel = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
var errUnreachable = errors.New("upstream TCP connection unavailable")

type upstreams struct {
	primary, fallback *pgconn.Config
}

func validHost(host string) bool {
	name := strings.TrimSuffix(host, ".")
	if name == "" || len(name) > 253 {
		return false
	}
	if strings.Contains(name, ".") && strings.Trim(name, "0123456789.") == "" {
		return net.ParseIP(host) != nil
	}
	for label := range strings.SplitSeq(name, ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func dialWithin(budget time.Duration) pgconn.DialFunc {
	d := net.Dialer{Timeout: budget}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := d.DialContext(ctx, network, address)
		if err != nil {
			return nil, errUnreachable // Only DNS and TCP establishment can trigger failover.
		}
		return conn, nil
	}
}

func configure() (*upstreams, error) {
	host := os.Getenv("HUM_PG_HOST")
	fallback, hasFallback := os.LookupEnv("HUM_PG_FALLBACK_HOST")
	if !validHost(host) || (hasFallback && !validHost(fallback)) {
		return nil, errors.New("specify one DNS name or IPv4 address per endpoint")
	}
	if hasFallback && strings.EqualFold(strings.TrimSuffix(host, "."), strings.TrimSuffix(fallback, ".")) {
		return nil, errors.New("specify a distinct fallback endpoint")
	}
	// The launcher passes only non-secret settings, never an operator-supplied DSN.
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(host, os.Getenv("HUM_PG_PORT")),
		User: url.User(os.Getenv("HUM_PG_USER")), Path: "/" + os.Getenv("HUM_PG_DATABASE"),
		RawQuery: "sslmode=verify-full&sslrootcert=/run/ca.crt&sslcertmode=disable&require_auth=scram-sha-256&channel_binding=require"}
	cfg, err := pgconn.ParseConfig(u.String())
	if err != nil || cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify || len(cfg.Fallbacks) != 0 {
		return nil, errors.New("invalid upstream TLS configuration or CA")
	}
	cert, hasCert := os.LookupEnv("HUM_PG_CLIENT_CERT_FILE")
	key, hasKey := os.LookupEnv("HUM_PG_CLIENT_KEY_FILE")
	if hasCert != hasKey {
		return nil, errors.New("both client certificate and key files are required")
	}
	if hasCert {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return nil, errors.New("cannot load mounted client certificate and key pair")
		}
		cfg.TLSConfig.Certificates = []tls.Certificate{pair}
		cfg.SSLCertMode = "require" // No success if the server never requests this certificate.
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
	// Delegate DNS and IP selection to net.Dialer. Give pgconn exactly one transport
	// candidate per hostname: it must never try another IP after a TLS or auth error.
	cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
	cfg.DialFunc = dialWithin(timeout)
	up := &upstreams{primary: cfg}
	if hasFallback {
		up.fallback = cfg.Copy()
		up.fallback.Host = fallback
		up.fallback.TLSConfig.ServerName = fallback
		cfg.DialFunc = dialWithin(timeout / 2) // Reserve part of the shared five-second budget.
	}
	return up, nil
}

// Consume exactly the bounded startup frame, leaving even a pipelined query in the socket.
// Reject client-controlled settings rather than ignoring them or passing them to migrations.
func startup(c net.Conn, cfg *pgconn.Config) string {
	var length [4]byte
	if _, err := io.ReadFull(c, length[:]); err != nil {
		return ""
	}
	n := binary.BigEndian.Uint32(length[:])
	if n < 8 || n > 1024 {
		return ""
	}
	body := make([]byte, n-4)
	var start pgproto3.StartupMessage
	if _, err := io.ReadFull(c, body); err != nil || start.Decode(body) != nil || start.ProtocolVersion != pgproto3.ProtocolVersion30 {
		return ""
	}
	p := start.Parameters
	if len(p) != len(cfg.RuntimeParams)+2 || p["user"] != cfg.User || p["database"] != cfg.Database {
		return ""
	}
	for k, v := range cfg.RuntimeParams {
		if k == "application_name" && (p[k] == "hum-native-reader" || p[k] == "hum-native-writer" || p[k] == "hum-native-flex") {
			continue
		}
		if p[k] != v {
			return ""
		}
	}
	return p["application_name"]
}

func (up *upstreams) connect(name string) (*pgconn.HijackedConn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for _, cfg := range [2]*pgconn.Config{up.primary, up.fallback} {
		if cfg == nil || ctx.Err() != nil {
			break
		}
		if name != cfg.RuntimeParams["application_name"] {
			cfg = cfg.Copy()
			cfg.RuntimeParams["application_name"] = name
		}
		pg, err := pgconn.ConnectConfig(ctx, cfg)
		if errors.Is(err, errUnreachable) {
			continue
		}
		if err != nil {
			break
		}
		if err = pg.SyncConn(ctx); err == nil {
			if remote, err := pg.Hijack(); err == nil {
				return remote, nil
			}
		}
		pg.Close(ctx)
		return nil, errors.New("cannot synchronize upstream session")
	}
	// Do not print pgconn errors: server-controlled text or connection details may be sensitive.
	return nil, errors.New("upstream connection refused: check network, server name, CA, client identity and SCRAM credentials")
}

func serve(local net.Conn, up *upstreams) {
	defer local.Close()
	local.SetDeadline(time.Now().Add(timeout))
	name := startup(local, up.primary)
	if name == "" {
		return
	}
	remote, err := up.connect(name)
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
	up, err := configure()
	if err != nil {
		return err
	}
	// Do not advertise a socket until a real verified login succeeds.
	probe, err := up.connect(up.primary.RuntimeParams["application_name"])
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
				serve(local, up)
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
