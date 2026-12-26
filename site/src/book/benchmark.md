# Performance

Choose the PostgreSQL comparison for an app that reads or writes data, or the native counter for a small HTTP response with no database.

## Choose a measurement {#alpha-32}

- **Serving an app:** Use the [service benchmark](#service). It measures completed HTTP requests, including the database work needed to answer them. Choose the workload closest to your route: update a record, return a JSON list or render HTML.
- **Comparing HTTP servers:** Use the [native counter](#run). It measures one read-only route over loopback, not the speed of a database-backed app.
- **Investigating a slow request:** Start with the app's [request ID and timings](operations.html#timing). Use the [batch comparison](#native-batch) if you're deciding how to write several rows in one transaction.

The [alpha.32 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.32) includes the raw measurements. Native Hum served a median 3,882 requests per second on authenticated PostgreSQL CRUD and 67,968 on the counter. The counter ran on a different VM and did no SQL: the gap does not measure the cost of a database. Neither number is a production capacity estimate.

## Run the PostgreSQL comparison {#service}

Use a full checkout on native x86-64 Linux with a local amd64 Docker Engine, logical CPUs 0 and 1 available, and OpenSSL 3 for the authenticated runs. The build downloads pinned dependencies; you do not need to install PostgreSQL, Node, Go or Rust on the host. Run from the repository root:

```sh
./hum build bench/service/app
bench/service/bench.sh build
bench/service/bench.sh smoke > .hum/service-smoke.jsonl
bench/service/bench.sh run > .hum/service-bench.jsonl
```

Start with `smoke` to check that all four servers return the expected responses and commit the expected data. Only `run` measures performance: four rounds, eight clients, 256 warm-up units and 2,048 measured units per server and scenario in each round. A nonzero exit invalidates the entire file, even if some trials finished. Nothing publishes a port; trial containers and database volumes are removed on exit. Use `bench/service/bench.sh clean` to remove the comparison image.

## Choose a service workload {#service-method}

- **`postgres-crud`:** Create a note, read it, update it, read it, delete it and confirm it is gone. Each cycle makes six separate HTTP requests and commits six transactions. Throughput counts requests, not cycles.
- **`postgres-list`:** Read the first 16 of 17 notes in primary-key order. The client checks each key and decoded body.
- **`postgres-ssr`:** Render the same ordered rows into a full HTML document. The client checks the exact bytes, including escaped text. No browser rendering or hydration is timed.

Hosted Hum, native Hum, Gin and Axum each use one PostgreSQL writer and two readers. The server gets one logical CPU; the client and database share another. Each client waits for a complete, validated response before sending the next request. Server order rotates. Startup, seeding, warm-up and independent checks of committed rows are outside the measurement; network, serialization, storage and durable commits are inside it.

## Compare authenticated connections {#authenticated}

Use `authenticated` rows for the fairest comparison of database access: all four servers talk over private loopback to the same kind of connector. It verifies PostgreSQL's certificate and uses TLS 1.3 and SCRAM-SHA-256. The extra hop and encryption are measured; startup and login are not. This does not measure TLS in each server's own driver.

```sh
jq -r 'select(.type == "authenticated") | [.round,.framework,.scenario,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

Use `trial` instead to select the direct TCP rotation. Only native Hum uses passwordless TCP to its disposable database on isolated loopback. Do not use that trust rule in production or subtract the rotations to estimate encryption overhead.

## Read the service results {#service-results}

In the [alpha.32 PostgreSQL trials](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/service-bench.jsonl), median throughput over four authenticated rounds was:

- **CRUD:** native Hum 3,882, Axum 3,701, Gin 3,639 and hosted Hum 3,005 requests per second.
- **JSON list:** native Hum 5,868, Axum 5,273, Gin 5,124 and hosted Hum 4,089 requests per second.
- **HTML board:** native Hum 6,307, Axum 5,421, Gin 5,246 and hosted Hum 3,872 requests per second.

Keep the individual rounds and look at latency as well as throughput. `p95_us` is the time in microseconds within which 95% of requests finished in that trial, including reading and validating the body. For CRUD, `operations` separates create, update, delete and reads. Compare the same workload, transport and connection budget. A small local table does not model a growing dataset or a remote database.

In the [alpha.31 binding comparison](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.31/service-bench.jsonl), switching insert and update to [explicit text bindings](sql.html#typed-writes) lowered native TCP CRUD p95 in all three pairs (median change −10.42%). Delete also got faster without changing its SQL: all three operations used the same writer. This is evidence about that workload, not a latency guarantee for an individual statement.

## Compare one writer with four {#writers}

Filter the service results to `pool` for a hosted Hum experiment. Each client updates its own preloaded keys. The script alternates one and four writers, keeps two readers and the CPU budget fixed, and checks the final rows independently. Compare writer counts in the same round; this is not a test of writes to a contested row.

```sh
jq -r 'select(.type == "pool") | [.round,.writer_connections,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

## Decide whether to batch native writes {#native-batch}

The [batch experiment](sql.html#pipeline) compares four `db.execute` calls with one `db.execute_batch`. Both change the same four rows in **one serializable commit**. It checks that a failed fourth update rolls back all four and that readers never see a partly updated set. Compare methods within the same pool, workload and round.

In the [alpha.31 batch trials](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.31/batch-bench.jsonl), eight write-only clients with one writer gained 39.13% throughput by batching (median paired change across six rounds). With 16 clients alternating reads and writes and [two shared sessions](native.html#burst), write p95 fell 16.22% and read p95 fell 4.12%. With three dedicated writers, write p95 fell 3.01% but read p95 rose 2.45%. Measure both at the pool size you plan to use. The mixed test doubles the client count, so comparing the two workloads does not isolate the cost of reads.

```sh
./hum build bench/batch/app
bash bench/batch/bench.sh smoke > .hum/batch-smoke.jsonl
bash bench/batch/bench.sh run > .hum/batch-bench.jsonl
jq -es --arg mode run -f bench/batch/evidence.jq .hum/batch-bench.jsonl
jq -r 'select(.type == "trial" and .workload == "mixed-read-write") | [.round,.method,.pool,.requests_per_second,.operations.read.p95_us,.operations.write.p95_us] | @tsv' .hum/batch-bench.jsonl
```

`smoke` checks correctness on local Docker, including amd64 emulation. `run` requires native x86-64 Linux with local amd64 Docker and CPUs 0 and 1. It uses a disposable PostgreSQL volume and no published ports. Require a zero exit, a final `pass` and a successful evidence check before reporting results. Keep the JSONL and [runner details](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.31/batch-runner.txt) together.

## Measure a native Unix-socket deployment {#native-sql}

The service run also measures the same Hum app without the Node host, using a Unix socket to PostgreSQL. Select `native-sql` for one worker sharing one database session, or `native-split` for eight workers with one writer and two reserved readers. These run outside the four-server TCP rotation: transport and scheduling differ, not just the database connection count.

```sh
jq -r 'select(.type == "native-sql" or .type == "native-split") | [.round,.framework,.scenario,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

## Find where request time went {#diagnostics}

Use `timing` rows from the service run to inspect [native request timings](native.html#timing) without mixing instrumented requests into the throughput comparison. For example, read these columns for an update: client, database checkout, SQL, commit, application and time outside dispatch, all p95s in microseconds.

```sh
jq -r 'select(.type == "timing" and .scenario == "postgres-crud") | .operations.update as $u | [.framework,.round,$u.p95_us,($u.server_timing | .pool.p95_us,.sql.p95_us,.commit.p95_us,.app.p95_us,.outside.p95_us)] | @tsv' .hum/service-bench.jsonl
```

Outside-dispatch time includes HTTP, client checks and waiting for the listener; it is not a queue measurement. Do not add or subtract percentiles: the slowest SQL request may not be the slowest client request. For hosted Hum, compare queue and worker timings for the same operation; the worker interval includes database work.

To isolate JSON encoding and decoding, run `./hum build bench/service/codec`, then `./hum worker bench/service/codec`. It round-trips 16 rows without HTTP or a database. In the [alpha.32 codec results](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/codec.txt), even two launches of the baseline binary differed by 22.62% in encoding time. The corresponding native TCP list endpoint showed no clear speedup against alpha.31 (throughput −0.90%, client p95 −0.48% in matched pairs).

## Inspect a queued writer {#writer-trace}

Download [writer.jsonl](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.31/writer.jsonl) and [writer.sha256](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.31/writer.sha256) to the same directory. Verify the file and inspect each run's slowest request alongside its sampling window:

```sh
sha256sum -c writer.sha256
jq -c '{lane,round,slow:(.windows | map(select(.requests > 0)) | max_by(.slowest.client_us))}' writer.jsonl
```

`handoff_us` is already part of checkout. Runnable waits can overlap across threads, and a sampled PostgreSQL `IO:WalSync` wait need not belong to the slow request. To repeat the trace after the [paired service run](#paired), keep both release checkouts, the exported paths, the executables and the comparison image. Run `bash bench/service/diagnose.sh measure .hum/paired.jsonl > writer.jsonl`. These are separate instrumented requests, not the scored pairs.

## Compare Hum revisions {#paired}

Use trusted checkouts at the commits named in `bench/service/baseline` and `bench/service/reference`. From the candidate checkout, set their absolute paths and run:

```sh
export HUM_BENCH_BASELINE="$HOME/hum-prior" HUM_BENCH_REFERENCE="$HOME/hum-reference"
(cd "$HUM_BENCH_REFERENCE" && ./hum build bench/service/app)
bash bench/service/check-app.sh "$HUM_BENCH_REFERENCE" --build-inferred "$HUM_BENCH_BASELINE"
bench/service/bench.sh build
bench/service/bench.sh run > .hum/paired.jsonl
jq -r 'select(.type == "paired") | [.framework,.scenario,.round,.revision,.requests_per_second,.p95_us] | @tsv' .hum/paired.jsonl
```

Compare `baseline` with `candidate` within the same framework, scenario and round. They use the same app and machine, fresh databases and alternating order. `control` runs the same binary twice to show run-to-run variation. `replay` changes releases; `bindings` and `baseline-bindings` compare inferred and typed writes on a fixed runtime. Do not count controls as revision pairs or subtract their spread from a result.

## Interpret a regression warning {#regression}

A service metric warns if throughput falls or p95 rises by at least 10% in at least two of three matched rounds. The codec uses the same rule for time per operation; the SQLite query check requires six of ten batches. Reported changes are medians of changes within pairs, not changes between independent medians. The [alpha.32 verdict](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/regression.json) flagged none of 27 metrics. This rules out neither smaller regressions nor regressions in an unmeasured workload. The native counter is a separate experiment.

To run the [published benchmark workflow](https://github.com/Hardt-LLC/hum/actions/workflows/benchmark.yml) on a branch you control, choose `measure` (or `smoke` for correctness only). With GitHub CLI, substitute your branch and the successful run ID:

```sh
gh workflow run benchmark.yml --ref BRANCH -f profile=measure
gh run list --workflow benchmark.yml --branch BRANCH
gh run download RUN_ID -n service-benchmark -D results/service
node bench/service/regression.mjs measure results/service --enforce
```

The last command checks the completion manifest and raw files, then recomputes the reports. Exit `0` means valid evidence with no warning, `1` an enforced regression and `2` invalid evidence. For release downloads, put `service-bench.jsonl`, `codec.txt` and `completed.sha256` from one release in `results/service`, and save its `service-runner.txt` there as `runner.txt`. Use the matching source revision. A smoke run gives no performance verdict.

## Run the native counter {#run}

From a full checkout, use Bash and Docker with CPUs 0 and 1 available. Check the [native build requirements](native.html#start). The first build fetches images and dependencies. The measurement runs offline with no ports published.

```sh
./hum build examples/native
bench/http/bench.sh build
bench/http/bench.sh run -rounds 1 -connections 2 -warmup 32 -requests 256
bench/http/bench.sh run > .hum/http-bench.jsonl
```

The short command checks the protocol only. The default measurement uses three rounds, eight clients, 8,192 warm-up requests and 131,072 measured requests per server per round. To match the published load, use `bench/http/bench.sh run -warmup 4096 -requests 32768`. To compare another build of the counter, point `HUM_BENCH_NATIVE` at its Linux x86-64 executable. Use `bench/http/bench.sh clean` to remove the comparison image.

## What the counter measures {#method}

Each server handles `GET /api/count` by serializing a number. The client checks for `200`, JSON content type and the exact body `0`. It waits for the full response, opens a fresh socket every 64 requests and includes connection setup in the first request's latency. Timeouts, bad responses and lost connections invalidate the run; there are no retries. A new server starts for each trial, pinned to CPU 0 with the client on CPU 1. Order rotates; startup and warm-up are not timed.

## Read native counter results {#results}

In the [alpha.32 counter run](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/http-bench.jsonl), median completed requests per second over three rounds were 68,547 for Axum, 67,968 for native Hum and 47,614 for Gin. Inspect each round before summarizing your own run:

```sh
jq -r 'select(.framework) | [.framework,.round,.requests_per_second,.p50_us,.p95_us,.p99_us] | @tsv' .hum/http-bench.jsonl
```

A p99 of 500 means at least 99% of this trial's requests completed within 0.5 ms. The median of three p99s is not the p99 of all requests pooled together. Retain the JSONL, source revision, machine and Docker configuration. The `platform` field identifies the guest binary, not the host: on Arm, Docker emulates all three amd64 servers. Never present emulated rates as native results.

## Compare two counters or check socket cleanup {#native-pairs}

On native x86-64 Linux, build the current counter and HTTP image as [above](#run). For a revision comparison, set `HUM_BENCH_BASELINE` to the absolute path of a clean checkout pinned by `bench/service/baseline`:

```sh
export HUM_BENCH_BASELINE="$HOME/hum-prior"
(cd "$HUM_BENCH_BASELINE" && ./hum build examples/native)
bash bench/http/paired.sh measure > .hum/http-paired.jsonl
bash bench/http/paired.sh control > .hum/http-control.jsonl
```

`measure` alternates order across six pairs; `control` repeats the test with two launches of the current binary. `first_p95_us` includes the dial; `reuse_p95_us` covers later requests on existing sockets. In the [alpha.32 pairs](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/http-paired.jsonl), overall p95 changed by −0.21% while first-request p95 changes ranged from −8.53% to +11.95%. Compare the [same-binary control](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/http-control.jsonl) before claiming a latency win. Use `bash bench/http/paired.sh smoke` to check compatibility without scoring the builds.

For resource cleanup rather than speed, run `python3 bench/reliability/native.py measure > .hum/native-soak.jsonl` against the current build. Four clients churn connections for 15 minutes after warm-up. Every five minutes they disconnect while the server stays up. In the [alpha.32 socket drill](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/native-soak.jsonl), all three checkpoints reconciled acknowledged writes and returned to five descriptors and six threads, with 2,264 KiB RSS. This is not a guarantee against leaks under longer or different traffic. Use `hour` instead of `measure` for twelve windows. For storage faults and acknowledged-write audits, see the [recovery drills](operations.html#drill).

## Apply the results to your app {#limits}

Both benchmarks use closed-loop clients: when a response takes longer, the client sends its next request later. They do not model a fixed rate of incoming traffic. The counter also omits the database, hosted worker pool, authentication, proxy, logging and external network. Use it to compare HTTP serving under the same conditions, not to size a deployment. For a capacity decision, measure the route, data volume, access checks and request mix your users will actually use.
