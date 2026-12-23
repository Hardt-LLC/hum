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
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

const socket = "/pg/.s.PGSQL.5432"
const timeout = 5 * time.Second
const nativeOptions = "-c search_path=public -c standard_conforming_strings=on -c statement_timeout=5000 -c lock_timeout=2000"

var dnsLabel = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
var errUnreachable = errors.New("upstream TCP connection unavailable")
var identifier = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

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

// Check every directory, including ancestors of the private leaf. A root- or
// caller-owned sticky directory (e.g. /tmp) can contain trusted owned entries.
func validateParent(path string, private bool) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" || strings.ContainsAny(path, "\x00\r\n") {
		return errors.New("expected a clean absolute file path")
	}
	for dir := filepath.Dir(path); ; dir = filepath.Dir(dir) {
		fi, err := os.Lstat(dir)
		if err != nil || !fi.IsDir() {
			return errors.New("path must use physical directories")
		}
		owner := int(fi.Sys().(*syscall.Stat_t).Uid)
		if private && (owner != os.Geteuid() || fi.Mode() != os.ModeDir|0700) {
			return errors.New("socket directory must be caller-owned and mode 0700")
		}
		if (owner != 0 && owner != os.Geteuid()) || (fi.Mode().Perm()&0022 != 0 && fi.Mode()&os.ModeSticky == 0) {
			return errors.New("untrusted directory in path")
		}
		if dir == "/" {
			return nil
		}
		private = false
	}
}

func validateFile(path string, secret bool) error {
	if err := validateParent(path, false); err != nil {
		return err
	}
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() {
		return errors.New("expected a physical regular file")
	}
	stat := fi.Sys().(*syscall.Stat_t)
	owner, mode := int(stat.Uid), fi.Mode().Perm()
	if secret && (owner != os.Geteuid() || (fi.Mode() != 0400 && fi.Mode() != 0600) || stat.Nlink != 1) {
		return errors.New("secret must be caller-owned, single-link and mode 0400 or 0600")
	}
	if (owner != 0 && owner != os.Geteuid()) || mode&0022 != 0 {
		return errors.New("untrusted certificate file owner or permissions")
	}
	return nil
}

// The container accepts the same startup names as the native wire client.
// The standalone command uses the launcher's narrower identifier syntax.
func validName(name string, standalone bool) bool {
	return name != "" && len(name) <= 63 && !strings.ContainsRune(name, 0) && (!standalone || identifier.MatchString(name))
}

func configure(standalone bool) (*upstreams, error) {
	host := os.Getenv("HUM_PG_HOST")
	fallback, hasFallback := os.LookupEnv("HUM_PG_FALLBACK_HOST")
	if !validHost(host) || (hasFallback && !validHost(fallback)) {
		return nil, errors.New("specify one DNS name or IPv4 address per endpoint")
	}
	if hasFallback && strings.EqualFold(strings.TrimSuffix(host, "."), strings.TrimSuffix(fallback, ".")) {
		return nil, errors.New("specify a distinct fallback endpoint")
	}
	port, user, database := os.Getenv("HUM_PG_PORT"), os.Getenv("HUM_PG_USER"), os.Getenv("HUM_PG_DATABASE")
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 || strconv.FormatUint(n, 10) != port || !validName(user, standalone) || !validName(database, standalone) {
		return nil, errors.New("specify a TCP port (1–65535) and valid role and database names")
	}
	ca, passwordFile := "/run/ca.crt", "/run/password"
	if standalone {
		ca, passwordFile = os.Getenv("HUM_PG_CA_FILE"), os.Getenv("HUM_PG_PASSWORD_FILE")
		if err := validateFile(ca, false); err != nil {
			return nil, fmt.Errorf("HUM_PG_CA_FILE: %w", err)
		}
		if err := validateFile(passwordFile, true); err != nil {
			return nil, fmt.Errorf("HUM_PG_PASSWORD_FILE: %w", err)
		}
	}
	// ParseConfig merges libpq environment settings (including service files).
	// This process is a dedicated connector: discard them before pgconn can
	// interpret them and disable implicit credential files in the user's home.
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, "PG") {
			os.Unsetenv(key)
		}
	}
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(host, port), User: url.User(user), Path: "/" + database,
		RawQuery: "sslmode=verify-full&sslrootcert=" + url.QueryEscape(ca) + "&sslcertmode=disable&passfile=/dev/null&require_auth=scram-sha-256&channel_binding=require"}
	cfg, err := pgconn.ParseConfig(u.String())
	if err != nil || cfg.User != user || cfg.Database != database || cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify || len(cfg.Fallbacks) != 0 {
		return nil, errors.New("invalid upstream TLS configuration or CA")
	}
	cfg.TLSConfig.MinVersion = tls.VersionTLS12
	cert, hasCert := os.LookupEnv("HUM_PG_CLIENT_CERT_FILE")
	key, hasKey := os.LookupEnv("HUM_PG_CLIENT_KEY_FILE")
	if hasCert != hasKey {
		return nil, errors.New("both client certificate and key files are required")
	}
	if hasCert {
		if standalone {
			if err := validateFile(cert, false); err != nil {
				return nil, fmt.Errorf("HUM_PG_CLIENT_CERT_FILE: %w", err)
			}
			if err := validateFile(key, true); err != nil {
				return nil, fmt.Errorf("HUM_PG_CLIENT_KEY_FILE: %w", err)
			}
		}
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return nil, errors.New("cannot load mounted client certificate and key pair")
		}
		cfg.TLSConfig.Certificates = []tls.Certificate{pair}
		cfg.SSLCertMode = "require" // No success if the server never requests this certificate.
	}
	f, err := os.Open(passwordFile)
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

func (up *upstreams) connect(parent context.Context, name string) (*pgconn.HijackedConn, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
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
	remote, err := up.connect(context.Background(), name)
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

type socketListener struct {
	*net.UnixListener
	path  string
	inode os.FileInfo
}

func (l *socketListener) Close() error {
	// The operator owns the private directory and must not move or reuse the
	// path during shutdown. Skip cleanup if the name already changed hands.
	fi, err := os.Lstat(l.path)
	if err == nil && os.SameFile(l.inode, fi) {
		err = os.Remove(l.path)
	}
	if os.IsNotExist(err) {
		err = nil
	}
	return errors.Join(err, l.UnixListener.Close())
}

func listenSocket(path string, standalone bool) (*socketListener, error) {
	if standalone {
		if err := validateParent(path, true); err != nil {
			return nil, err
		}
	} else {
		// Only the container can write its per-instance volume. Docker restart
		// can leave a stale socket, unlike a caller-supplied standalone path.
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	// bind(2) refuses existing entries. Never remove one in standalone mode.
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	fi, err := os.Lstat(path)
	if err != nil {
		l.Close()
		return nil, err
	}
	l.SetUnlinkOnClose(false)
	bound := &socketListener{l, path, fi}
	if err = os.Chmod(path, 0600); err != nil {
		bound.Close()
		return nil, err
	}
	return bound, nil
}

func run(ctx context.Context, standalone bool) (runErr error) {
	path := socket
	if standalone {
		path = os.Getenv("HUM_NATIVE_PG_SOCKET")
		if err := validateParent(path, true); err != nil {
			return fmt.Errorf("HUM_NATIVE_PG_SOCKET: %w", err)
		}
		if _, err := os.Lstat(path); err == nil {
			return errors.New("HUM_NATIVE_PG_SOCKET already exists")
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	up, err := configure(standalone)
	if err != nil {
		return err
	}
	// Do not advertise a socket until a real verified login succeeds.
	probe, err := up.connect(ctx, up.primary.RuntimeParams["application_name"])
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	probe.Conn.Close()
	if ctx.Err() != nil {
		return nil
	}
	listener, err := listenSocket(path, standalone)
	if err != nil {
		return err
	}
	var sessions sync.WaitGroup
	defer func() {
		runErr = errors.Join(runErr, listener.Close())
		// Stop admitting sessions and let active requests finish, but never
		// hang shutdown on an idle database connection.
		done := make(chan struct{})
		go func() { sessions.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(timeout):
		}
	}()
	stop := context.AfterFunc(ctx, func() { listener.SetDeadline(time.Now()) })
	defer stop()
	slots := make(chan struct{}, 8) // At most one session per native worker.
	for {
		local, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			sessions.Go(func() {
				defer func() { <-slots }()
				serve(local, up)
			})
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
	standalone := len(os.Args) == 2 && os.Args[1] == "listen"
	if len(os.Args) != 1 && !standalone {
		fmt.Fprintln(os.Stderr, "usage: hum-pg listen (container: pg-tunnel [wait])")
		os.Exit(2)
	}
	syscall.Umask(0177) // Socket mode is private even at bind, before chmod.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, standalone); err != nil {
		log.Fatal(err)
	}
}
