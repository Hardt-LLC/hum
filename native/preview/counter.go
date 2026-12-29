package preview

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"time"
)

// Counter serves a disposable, trusted in-memory starter. Only this goroutine
// talks to the worker: one unprefixed request gets one unprefixed JSON reply.
func (s Starter) Counter(parent context.Context, port int) error {
	if s.Result != nil {
		*s.Result = Report{Failed: "starting the disposable counter"}
		defer func() {
			if !s.Result.OK && len(s.Result.Findings) == 0 {
				*s.Result = workerProblem.failure(s.Result.Failed)
			}
		}()
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	cmd, err := s.appWorker(ctx, "native")
	if err != nil {
		return err
	}
	p, err := startProcess(cmd)
	if err != nil {
		return errWorker
	}
	defer p.close()

	deadline := time.AfterFunc(30*time.Second, cancel)
	greeting, err := readFrame(p.out)
	if !deadline.Stop() || err != nil || !bytes.Equal(greeting, []byte("http\t1\tsession\ttrace\troles")) {
		if parent.Err() != nil {
			return nil
		}
		return errWorker
	}
	if s.Result != nil {
		// Ask the actual worker for the home page without opening a socket.
		// Only its status can influence the report, never the response body.
		s.Result.Failed = "GET /"
		deadline.Reset(10 * time.Second)
		frame, err := p.exchange([]byte("GET\t/\t\t\t\n"))
		if !deadline.Stop() || err != nil {
			return errWorker
		}
		rep, err := decodeReply(frame)
		if err != nil {
			return errWorker
		}
		if rep.Status != http.StatusOK {
			*s.Result = counterProblem.failure("GET /")
			s.Result.Method, s.Result.Route = "GET", "/"
			s.Result.ExpectedStatus, s.Result.ActualStatus = []int{http.StatusOK}, rep.Status
			s.Result.Reason = "Expected HTTP 200, received " + strconv.Itoa(rep.Status) + "."
			return errWorker
		}
		*s.Result = Report{OK: true, Checks: []string{"GET /"}}
		return nil
	}
	calls := make(chan counterCall)
	handler := func(host string) http.Handler { return counterHTTP(host, calls, ctx.Done()) }
	var serving chan error
	if s.attach != nil {
		detach, err := s.attach(ctx, s.Revision, handler)
		if err != nil {
			return err
		}
		defer detach()
		// Release requests waiting for a failed worker before draining them.
		defer cancel()
	} else {
		listener, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(port))
		if err != nil {
			return err
		}
		defer listener.Close()
		host := listener.Addr().String()
		srv := http.Server{
			Handler: handler(host), DisableGeneralOptionsHandler: true,
			ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second,
			WriteTimeout: 35 * time.Second, IdleTimeout: 30 * time.Second,
			MaxHeaderBytes: 16384, ErrorLog: log.New(io.Discard, "", 0),
			BaseContext: func(net.Listener) context.Context { return ctx },
		}
		if _, err := fmt.Printf("http://%s/\n", host); err != nil {
			return err
		}
		serving = make(chan error, 1)
		go func() { serving <- srv.Serve(listener) }()
		defer srv.Close()
	}
	for {
		select {
		case err := <-serving:
			return err
		case <-ctx.Done():
			if parent.Err() != nil {
				return nil
			}
			return errWorker
		case call := <-calls:
			deadline.Reset(10 * time.Second)
			frame, err := p.exchange(call.line)
			if !deadline.Stop() || err != nil {
				if parent.Err() != nil {
					return nil
				}
				return errWorker
			}
			rep, err := decodeReply(frame)
			if err != nil {
				return errWorker
			}
			call.result <- rep // Buffered: a disconnected client cannot stall the worker.
		}
	}
}

// The five fields are method, original target, empty user, media type, body.
// No optional session, roles or trace field: trace enables trusted uploads.
func counterFrame(host string, r *http.Request) ([]byte, int) {
	if r.Host != host || len(r.Header.Values("Host")) != 0 {
		return nil, 403
	}
	origin := r.Header.Values("Origin")
	safe := r.Method == "GET" || r.Method == "HEAD" || r.Method == "OPTIONS"
	if len(origin) == 0 && !safe || len(origin) != 0 && (len(origin) != 1 || origin[0] != "http://"+host) {
		return nil, 403
	}
	site := r.Header.Values("Sec-Fetch-Site")
	if len(site) != 0 && (len(site) != 1 || site[0] != "same-origin" && site[0] != "none") ||
		len(r.Header.Values("Access-Control-Request-Method")) != 0 || len(r.Header.Values("Access-Control-Request-Headers")) != 0 ||
		len(r.Header.Values("Access-Control-Request-Private-Network")) != 0 {
		return nil, 403
	}
	if len(r.Header.Values("Authorization")) != 0 || len(r.Header.Values("Proxy-Authorization")) != 0 || len(r.Header.Values("Cookie")) != 0 {
		return nil, 401
	}
	if len(r.TransferEncoding) != 0 || len(r.Trailer) != 0 || len(r.Header.Values("Expect")) != 0 || len(r.Header.Values("Upgrade")) != 0 {
		return nil, 400
	}
	if r.ContentLength > 65536 {
		return nil, 413
	}
	typ, body, status := input(r)
	if status != 0 {
		return nil, status
	}
	return []byte(r.Method + "\t" + wireField.Replace(r.RequestURI) + "\t\t" + typ + "\t" + wireField.Replace(body) + "\n"), 0
}

type counterCall struct {
	line   []byte
	result chan reply
}

func counterHTTP(host string, calls chan<- counterCall, stopped <-chan struct{}) http.Handler {
	return protectHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		line, status := counterFrame(host, r)
		if status != 0 {
			accountError(w, status, http.StatusText(status))
			return
		}
		call := counterCall{line: line, result: make(chan reply, 1)}
		queue, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		select {
		case calls <- call:
		case <-stopped:
			w.WriteHeader(503)
			return
		case <-queue.Done():
			w.WriteHeader(503)
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-stopped:
			w.WriteHeader(503)
		case rep := <-call.result:
			writeReply(w, r.Method, rep, false)
		}
	}))
}
