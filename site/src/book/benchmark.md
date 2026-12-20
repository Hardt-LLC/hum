# Measure HTTP throughput and latency

How long does it take to read a counter over a persistent TCP connection? This benchmark requests the same JSON counter from Hum, Gin and Axum. It measures completed requests per second and client-observed latency, not just how fast a router can dispatch a function.

## Reproduce a run {#run}

Use a full checkout, Bash and Docker Engine with at least two available logical CPUs (0 and 1). Building Hum also needs the memory and instruction-set support described in the [native listener guide](native.html#start). The first build downloads compiler images and dependencies. The measurements themselves run without external network access. Each client sends `GET /api/count`. Run from the repository root:

```
./hum build examples/native
bench/http/bench.sh build
bench/http/bench.sh run > .hum/http-bench.jsonl && cat .hum/http-bench.jsonl
```

The runner mounts `.hum/bin/examples/native/native` read-only. Set `HUM_BENCH_NATIVE` to compare a different build of that example. It must be a Linux x86-64 executable that implements persistent HTTP/1.1. There is no Node server, port publication, Docker bridge or proxy in the request path. Nothing else needs to listen on your host.

The default is three rounds, eight simultaneous clients, 8,192 warm-up requests and 131,072 measured requests per server per round. For a quick protocol check, shorten the run without changing the endpoint:

```
bench/http/bench.sh run -rounds 1 -connections 2 -warmup 32 -requests 256
```

A nonzero exit invalidates the comparison, even if earlier rows were printed. A client timeout, malformed response, wrong status or body, or lost persistent connection is an error, not a completed sample. Do not publish the short protocol check as a performance result.

## What is held constant {#method}

Each server is a `linux/amd64` executable. Hum runs the proved `examples/native` binary with `--hum-native`. Its target requests Rattle `o3 = True`; upstream's [release rule](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/bazel/rules.bzl) passes `-O3` and permits fallback to fewer optimizations. This is the deployable Hum example, not a separately tuned route implementation. Gin 1.11.0 uses Go 1.25.7's ordinary optimized build, release mode and no logging middleware. Axum 0.8.8 uses Rust 1.93.1, Tokio 1.49.0 and `cargo build --release --locked`. Each handler serializes a numeric count; none serves a prebuilt response. The Dockerfile pins image digests. Go module versions and checksums and the Rust dependency lock are in `bench/http/`.

One container runs a single server at a time, pinned to CPU 0. The same Go client runs on CPU 1. They share a two-CPU quota and a 512 MiB memory limit, with no swap allowance above that limit. Both Go processes use `GOMAXPROCS=1`; Tokio uses one worker thread. A fresh server starts for each trial. The order rotates: Hum/Gin/Axum, Gin/Axum/Hum, then Axum/Hum/Gin. Startup, readiness and warm-up are outside the measured interval.

Each client connects over IPv4 loopback, issues one HTTP/1.1 request at a time and consumes the entire response before sending another. The check requires status `200`, JSON content type and exactly the byte `0`. There are no redirects, automatic retries, cookies, TLS, compression or pipelining. Every client opens a new socket after 64 requests, below the Hum listener's per-connection cap. New sockets start the measured phase, and connection setup counts toward the first request's latency. With the defaults there are exactly 2,048 measured TCP connections per server per round.

## Read the measurements {#results}

The first JSON line records the UTC time, Docker engine version and architecture, image ID, server binary hashes, limits and workload. Each subsequent line gives the framework, round, position, completed request and connection counts, measured seconds, requests per second, and nearest-rank p50, p95 and p99 in **microseconds**. A p99 of 500 means at least 99% of requests in that trial completed within 0.5 ms. The clock includes the response body read and validation; throughput uses elapsed wall time for the entire batch.

Read all trials before summarizing. For example, with `jq` installed this prints one tab-separated row per trial, in run order:

```
jq -r 'select(.framework) | [.framework,.round,.requests_per_second,.p50_us,.p95_us,.p99_us] | @tsv' .hum/http-bench.jsonl
```

Compare medians across rounds for the same framework and workload, keeping the individual rows. The median of the per-round p99s is **not** the p99 of all pooled requests. Save the raw JSON lines and note the machine, physical CPU, Docker configuration, source revision and whether execution was emulated. The `platform` field reports the guest binary target; an Arm Docker engine runs **all** the amd64 binaries under emulation. Those numbers are not native x86-64 results. Never mix rows across architectures or compare an emulated Hum result with a host-native Go or Rust result.

The [GitHub Actions benchmark](https://github.com/Hardt-LLC/hum/actions/workflows/benchmark.yml) runs on an x86-64 Ubuntu VM. It uses `bench/http/bench.sh run -warmup 4096 -requests 32768` for three rotating rounds. Download the `http-benchmark` artifact for the trial data and runner details. VM results can vary between runs. The [alpha.6 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.6) includes the raw JSON lines, machine details and the median and range of the measurements.

## Know the limits {#limits}

This is a closed-loop, single-server-CPU test of one small, read-only JSON route. The client backs off naturally when responses slow; it does not model independent arrivals or measure queueing under a fixed offered rate. The client itself can limit throughput. CPU affinity keeps the two processes off the same logical CPU but cannot eliminate shared caches, other tenants, VM scheduling or power management. Run on an idle machine and report spread, not a blanket ranking of frameworks.

There is no authentication, database, worker pool, request logging, reverse proxy or external network in this workload. It does not measure hosted Hum, write contention or slow clients. To remove the dedicated measurement image, run `bench/http/bench.sh clean`. The container already removed itself. Remove `.hum/http-bench.jsonl` separately if you no longer need the measurements; shared Docker base layers, build caches and the Hum build are left intact.
