// The load generator runs inside the same isolated network namespace as the server.
package main

import (
	"bufio"
	"crypto/sha256"
	"debug/elf"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

const address = "127.0.0.1:4317"
const perSocket = 64
const timeout = 5 * time.Second

var getCount = []byte("GET /api/count HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nAccept: application/json\r\nConnection: keep-alive\r\n\r\n")

type measurement struct {
	Requests    int     `json:"requests"`
	Connections int     `json:"connections"`
	Seconds     float64 `json:"seconds"`
	Rate        float64 `json:"requests_per_second"`
	P50         float64 `json:"p50_us"`
	P95         float64 `json:"p95_us"`
	P99         float64 `json:"p99_us"`
	FirstP95    float64 `json:"first_p95_us"`
	ReuseP95    float64 `json:"reuse_p95_us"`
}

func exchange(c net.Conn, in *bufio.Reader) error {
	if err := c.SetDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	if _, err := c.Write(getCount); err != nil {
		return err
	}
	r, err := http.ReadResponse(in, nil)
	if err != nil {
		return err
	}
	media, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if r.StatusCode != 200 || r.Proto != "HTTP/1.1" || r.Close || !strings.EqualFold(strings.TrimSpace(media), "application/json") {
		return fmt.Errorf("unexpected %s %s, Content-Type %q, close=%t", r.Proto, r.Status, media, r.Close)
	}
	var body [2]byte
	// A short ReadFull conflates a clean EOF with a truncated response.
	n, err := r.Body.Read(body[:])
	if n == 1 && err == nil {
		var extra int
		extra, err = r.Body.Read(body[1:])
		n += extra
	}
	if n != 1 || err != io.EOF || body[0] != '0' {
		return fmt.Errorf("expected exactly one JSON byte 0, got %q (%v)", body[:n], err)
	}
	return r.Body.Close()
}

// Exactly one request in flight per worker; no retries, pipelining or reconnect on failure.
func worker(addr string, latency []time.Duration) (int, error) {
	var connections int
	for len(latency) > 0 {
		start := time.Now() // Include handshake cost in the first request of each batch.
		c, err := net.DialTimeout("tcp4", addr, timeout)
		if err != nil {
			return connections, err
		}
		connections++
		in := bufio.NewReader(c)
		batch := min(perSocket, len(latency))
		for i := range batch {
			if i != 0 {
				start = time.Now()
			}
			if err := exchange(c, in); err != nil {
				c.Close()
				return connections, err
			}
			latency[i] = time.Since(start)
		}
		if err := c.Close(); err != nil {
			return connections, err
		}
		latency = latency[batch:]
	}
	return connections, nil
}

func sample(addr string, requests, concurrency int) (measurement, error) {
	latency := make([]time.Duration, requests)
	type outcome struct {
		connections int
		err         error
	}
	out := make([]outcome, concurrency)
	var done sync.WaitGroup
	gate := make(chan struct{})
	for i := range concurrency {
		lo, hi := i*requests/concurrency, (i+1)*requests/concurrency
		done.Add(1)
		go func() {
			defer done.Done()
			<-gate
			out[i].connections, out[i].err = worker(addr, latency[lo:hi])
		}()
	}
	start := time.Now()
	close(gate)
	done.Wait()
	seconds := time.Since(start).Seconds()
	var connections int
	for _, w := range out {
		if w.err != nil {
			return measurement{}, w.err
		}
		connections += w.connections
	}
	return summarize(latency, concurrency, connections, seconds), nil
}

func percentile(sorted []time.Duration, p int) float64 {
	if len(sorted) == 0 {
		return 0 // The readiness probe makes a single request.
	}
	return float64(sorted[(p*len(sorted)+99)/100-1]) / float64(time.Microsecond)
}

// Partition in place after the clock stops. Each worker rotates independently,
// so every worker's first sample includes a dial, even after a partial batch.
func summarize(latency []time.Duration, concurrency, connections int, seconds float64) measurement {
	n, first := len(latency), 0
	for worker := range concurrency {
		for i := worker * n / concurrency; i < (worker+1)*n/concurrency; i += perSocket {
			latency[first], latency[i] = latency[i], latency[first]
			first++
		}
	}
	slices.Sort(latency[:first])
	slices.Sort(latency[first:])
	m := measurement{Requests: n, Connections: connections, Seconds: seconds, Rate: float64(n) / seconds,
		FirstP95: percentile(latency[:first], 95), ReuseP95: percentile(latency[first:], 95)}
	slices.Sort(latency)
	m.P50, m.P95, m.P99 = percentile(latency, 50), percentile(latency, 95), percentile(latency, 99)
	return m
}

func binaryID(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	header, err := elf.NewFile(f)
	if err != nil {
		return "", err
	}
	if header.Machine != elf.EM_X86_64 || header.Class != elf.ELFCLASS64 {
		return "", fmt.Errorf("%s is not a linux/amd64 ELF executable", path)
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

func trial(name string, warm, requests, concurrency int) (measurement, error) {
	args := []string{"-c", "0", "/bench/" + name}
	if name == "hum" {
		args = append(args, "--hum-native")
	}
	cmd := exec.Command("taskset", args...)
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	if err := cmd.Start(); err != nil {
		return measurement{}, err
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err := sample(address, 1, 1)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.ECONNREFUSED) || time.Now().After(deadline) {
			return measurement{}, fmt.Errorf("readiness: %w", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := sample(address, warm, concurrency); err != nil {
		return measurement{}, fmt.Errorf("warm-up: %w", err)
	}
	return sample(address, requests, concurrency)
}

func run() error {
	warm := flag.Int("warmup", 8192, "validated, unmeasured requests per trial")
	requests := flag.Int("requests", 131072, "validated, measured requests per trial")
	concurrency := flag.Int("connections", 8, "maximum concurrent connections")
	rounds := flag.Int("rounds", 3, "cycles; starting server rotates")
	only := flag.String("only", "", "measure one of hum, gin, axum instead of comparing all three")
	flag.Parse()
	minRequests := 2 * *concurrency // Each worker must actually reuse a connection.
	if flag.NArg() != 0 || *concurrency < 1 || *concurrency > 64 || *rounds < 1 || *rounds > 9 || *requests < minRequests || *warm < minRequests || *warm > 262144 || *requests > 262144 {
		return fmt.Errorf("use 1..64 connections, 1..9 rounds, and 2*connections..262144 warmup and measured requests")
	}
	names := []string{"hum", "gin", "axum"}
	if *only != "" {
		if !slices.Contains(names, *only) {
			return fmt.Errorf("unknown framework: %s", *only)
		}
		names = []string{*only}
	}
	ids := map[string]string{}
	for _, n := range names {
		h, err := binaryID("/bench/" + n)
		if err != nil {
			return err
		}
		ids[n] = h
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(map[string]any{
		"type": "environment", "utc": time.Now().UTC(), "image": os.Getenv("BENCH_IMAGE_ID"), "docker_server_arch": os.Getenv("BENCH_ENGINE_ARCH"), "docker_server_version": os.Getenv("BENCH_ENGINE_VERSION"),
		"platform": "linux/amd64", "server_cpu": 0, "client_cpu": 1, "memory_mib": 512, "sha256": ids, "rounds": *rounds, "workers": *concurrency, "warmup": *warm, "requests": *requests, "requests_per_socket": perSocket,
	}); err != nil {
		return err
	}
	for r := range *rounds {
		for j := range names {
			name := names[(r+j)%len(names)]
			m, err := trial(name, *warm, *requests, *concurrency)
			if err != nil {
				return fmt.Errorf("round %d, %s: %w", r+1, name, err)
			}
			row := struct {
				Framework string `json:"framework"`
				Round     int    `json:"round"`
				Position  int    `json:"position"`
				measurement
			}{name, r + 1, j + 1, m}
			if err := enc.Encode(row); err != nil {
				return err
			}
		}
	}
	return nil
}

func main() {
	log.SetFlags(0)
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
