// Benchmark fixture only. One downstream startup gets one independently verified
// upstream session; there is no transaction pooling, retry, or plaintext fallback.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

// Reconstruct the fixture's known settings. Never forward arbitrary options,
// role, database, replication, timeouts or search_path supplied over the socket.
func startup(lane string, msg pgproto3.FrontendMessage) (map[string]string, error) {
	s, ok := msg.(*pgproto3.StartupMessage)
	if !ok || s.Parameters["user"] != "bench" || s.Parameters["database"] != "native" {
		return nil, errors.New("expected benchmark startup")
	}
	p := map[string]string{"client_encoding": "UTF8"}
	switch lane {
	case "hum-tcp":
		role := s.Parameters["application_name"]
		if role != "hum-native-reader" && role != "hum-native-writer" {
			return nil, errors.New("expected native pool name")
		}
		p["application_name"] = role
		p["options"] = "-c search_path=public -c standard_conforming_strings=on -c statement_timeout=5000 -c lock_timeout=2000"
	case "hum":
		p["application_name"] = "hum"
		p["options"] = "-c standard_conforming_strings=on -c search_path=public"
		p["statement_timeout"], p["lock_timeout"] = "30000", "5000"
	case "gin", "axum":
		// These fixtures use the database defaults.
	default:
		return nil, errors.New("unknown lane")
	}
	return p, nil
}

func serve(client net.Conn, base *pgconn.Config, lane string, receipts *os.File) error {
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	deadline, _ := ctx.Deadline()
	if err := client.SetDeadline(deadline); err != nil {
		return err
	}
	local := pgproto3.NewBackend(client, client)
	msg, err := local.ReceiveStartupMessage()
	if err != nil {
		return err
	}
	cfg := base.Copy()
	cfg.RuntimeParams, err = startup(lane, msg)
	if err != nil {
		return err
	}
	db, err := pgconn.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	// Close also covers errors before Hijack. Afterwards the transport is ours.
	defer db.Close(ctx)
	t, ok := db.Conn().(*tls.Conn)
	if !ok || len(t.ConnectionState().VerifiedChains) == 0 || t.ConnectionState().Version != tls.VersionTLS13 {
		return errors.New("upstream did not negotiate verified TLS 1.3")
	}
	result := db.ExecParams(ctx, "SELECT system_user", nil, nil, nil, nil).Read()
	if result.Err != nil {
		return result.Err
	}
	if len(result.Rows) != 1 || len(result.Rows[0]) != 1 || string(result.Rows[0][0]) != "scram-sha-256:bench" {
		return errors.New("upstream did not authenticate the benchmark role with SCRAM")
	}
	if err := db.SyncConn(ctx); err != nil {
		return err
	}
	h, err := db.Hijack()
	if err != nil {
		return err
	}
	defer h.Conn.Close()
	if _, err := fmt.Fprintf(receipts, "{\"pid\":%d,\"system_user\":%q}\n", h.PID, result.Rows[0][0]); err != nil {
		return err
	}
	local.Send(&pgproto3.AuthenticationOk{})
	for k, v := range h.ParameterStatuses {
		local.Send(&pgproto3.ParameterStatus{Name: k, Value: v})
	}
	local.Send(&pgproto3.BackendKeyData{ProcessID: h.PID, SecretKey: h.SecretKey})
	local.Send(&pgproto3.ReadyForQuery{TxStatus: h.TxStatus})
	if err := local.Flush(); err != nil {
		return err
	}
	if err := client.SetDeadline(time.Time{}); err != nil {
		return err
	}
	cancel() // setup is complete; the benchmark client bounds individual requests
	go func() {
		io.Copy(h.Conn, client)
		h.Conn.Close()
	}()
	io.Copy(client, h.Conn)
	return nil
}

func main() {
	if len(os.Args) != 2 {
		log.Fatal("expected one benchmark lane")
	}
	cfg, err := pgconn.ParseConfig("host=127.0.0.1 port=5432 user=bench dbname=native sslmode=verify-full sslrootcert=/run/bench.crt")
	if err != nil {
		log.Fatal(err)
	}
	password, err := os.ReadFile("/run/bench.password")
	if err != nil {
		log.Fatal(err)
	}
	cfg.Password = strings.TrimSpace(string(password))
	cfg.TLSConfig.MinVersion = tls.VersionTLS13
	receipts, err := os.OpenFile("/audit/receipts", os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		log.Fatal(err)
	}
	defer receipts.Close()
	listener, err := net.Listen("tcp4", "127.0.0.1:6432")
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	for {
		c, err := listener.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go func() {
			if err := serve(c, cfg, os.Args[1], receipts); err != nil && !errors.Is(err, io.EOF) {
				log.Printf("benchmark session: %v", err)
			}
		}()
	}
}
