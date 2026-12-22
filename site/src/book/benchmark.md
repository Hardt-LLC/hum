# Measure HTTP throughput and latency

Choose the service comparison for database-backed HTTP work, or the native counter baseline to isolate HTTP serving. Both compare Hum, Gin and Axum on loopback and report completed requests per second and client-observed latency. They exercise different deployments and must not share a ranking.

## Run the PostgreSQL service comparison {#service}

Use a native **x86-64 Linux** host and local amd64 Docker Engine with CPUs 0 and 1 available. The script refuses Arm and macOS rather than measuring emulation. No system PostgreSQL, Node, Go or Rust install is needed. From a full checkout:

```
./hum build bench/service/app
bench/service/bench.sh build
bench/service/bench.sh smoke > .hum/service-smoke.jsonl
bench/service/bench.sh run > .hum/service-bench.jsonl
```

`smoke` exercises all four TCP servers and workloads with two clients, two warm-up units and four measured units, in one round. Use it to check the protocol and database effects, not for performance claims. `run` uses four rounds, eight clients, 256 warm-up units and 2,048 measured units **per scenario per server per round**. No HTTP or database port is published. The build fetches locked dependencies and digest-pinned images; measurements run on an isolated loopback network. Use `bench/service/bench.sh clean` to remove the comparison image. The script removes trial containers and their PostgreSQL data volumes on exit.

## What the service workloads do {#service-method}

Each position in the hosted Hum/Gin/Axum/native Hum TCP rotation starts a new PostgreSQL 17.12 cluster on ordinary Docker volume storage. The extra Hum deployments use fresh databases on that position's cluster. No tmpfs, relaxed durability, bulk requests or response caches. The driver creates 17 numbered notes in descending order through HTTP. The list and board must return only the first 16 in ascending order. Each body includes non-ASCII text, quotes and HTML metacharacters.

- **`postgres-crud`:** One unit creates a uniquely keyed note with `POST`, reads it back, updates it with `PATCH`, reads the new value, deletes it and reads the key again. Each of the six requests is a separate committed transaction. Reads return an array: a single exact row before deletion and an empty array afterwards.
- **`postgres-list`:** One unit fetches the first 16 rows ordered by primary key. The client checks every key and body in order after decoding the JSON. JSON encoders can differ in escaping or field order without changing the values.
- **`postgres-ssr`:** One unit runs that same ordered query and renders the rows into a complete HTML document. Each renderer escapes the dynamic text. The client requires byte-for-byte equality, including the document shell, escaped characters, row order and closing tags. There is no browser or hydration phase.

Hum runs `node host/server.mjs --port 4317 -- /bench/app` with `HUM_DATABASE` set and `HUM_READERS=2`. The built Rattle executable runs directly as the application worker, not through a per-request container or QEMU. The host's normal worker protocol and SQL adapter remain in the measured path. Gin uses pgx pools; Axum uses deadpool-postgres and tokio-postgres. All four TCP contenders have one writer connection and two reader connections, execute parameterized SQL, use serializable writes and repeatable-read, read-only reads, and send successful replies only after commit. Each has a single logical server CPU; the client and PostgreSQL share another. Each container has a 1 GiB memory limit. Builds use the pinned compilers and optimized configurations, not development servers.

`hum-tcp` runs `/bench/app --hum-native 8 --postgres-tcp 127.0.0.1:5432 3 --readers 2` without Node or a mounted database socket. It uses the same checked application as hosted Hum. Only its disposable cluster admits passwordless TCP: `host native bench 127.0.0.1/32 trust`. The server receives no password. Database `native` belongs to login role `bench`, not a superuser. All containers in a trial share the cluster's isolated loopback network namespace. This benchmark trust rule is not a production authentication recommendation.

Before timing, the driver checks field validation, duplicate keys and missing mutations. A **separate PostgreSQL session** confirms that inserts, updates and deletes committed and that rejected writes did not alter the row. Every response in warm-up and measurement must pass its workload checks. The driver also verifies the complete table outside each timed batch. A timeout, unexpected result or process failure invalidates the run; do not use partially written JSON lines.

For each of the four TCP servers, the auditor briefly locks `notes` outside the timed batches. It sends three reads and two updates to missing IDs, observes two waiting read locks and one waiting write lock in `pg_locks`, then releases the lock and checks all five responses. For `hum-tcp`, the waiting backends must identify themselves as `hum-native-reader` on both reads and `hum-native-writer` on the write. The client records those labels and audits the same three TCP sessions after each scenario. This exercises lazy pools for the other servers without assuming all their connections stay open. After each scenario it checks that at most three application sessions are open, all over TCP. Each `trial` row records the observed read/write concurrency and transport; the report rejects missing or mismatched budgets.

Each closed-loop client sends one HTTP/1.1 request at a time over keep-alive. Batches start with fresh sockets. Server order rotates by round, as does scenario order; startup, seeding, correctness probes, warm-up and final database checks are not timed. A service result is not framework-only overhead: it includes network, pooling, serialization, validation, PostgreSQL, storage and the service's runtime. CPU contention between database and client, shared VM hardware, warm caches and durable-write latency can affect the results. A growing production dataset, a remote database and open-loop arrivals are different workloads.

## Compare the same authenticated database path {#authenticated}

The second rotation uses a fresh PostgreSQL cluster per position and the **same benchmark connector** for hosted Hum, native Hum, Gin and Axum. Install OpenSSL 3 on the Linux host for the temporary credentials. The isolated application-to-connector hop is plain loopback TCP on port 6432. The connector verifies the PostgreSQL certificate against the generated root and IP address, requires TLS 1.3 and authenticates `bench` with SCRAM-SHA-256. No credentials or database ports are published. The connector shares CPU 0 with the application; it does not pool sessions or retry queries.

An independent auditor uses a private Unix socket to check the active host rule, TLS sessions and PostgreSQL backend IDs against the connector's `system_user` records. It matches those IDs to the two blocked reads and one blocked write. Each workload reports a fresh audit of all three sessions. A missing session or an extra login invalidates the run. Startup and login are outside the timed batch. The extra hop and encryption of database traffic are inside it. These are **not** direct driver TLS measurements or a timing of the SCRAM handshake. Do not mix `authenticated` and `trial` rows.

```
jq -r 'select(.type == "authenticated") | [.round,.framework,.scenario,.requests_per_second,.p95_us,.authentication.verified_sessions] | @tsv' .hum/service-bench.jsonl
```

For hosted CRUD, `operations` includes `server_timing` for each of the six operations, with queue and worker p50, p95 and p99 in microseconds. These come from [Server-Timing](operations.html#timing). Compare the same operation between paired revisions. The worker interval includes database work. The two p95 values are independent percentiles; adding them does not give client p95.

## Isolate writer concurrency {#writers}

The service script also runs two **Hum-only** trials per round, separate from the four-server comparison. `type: pool` records time `PATCH` requests against distinct, preloaded keys. Each client has its own range of 2,048 seeded rows, with untouched rows separating active keys so writers need not modify the same index leaf. Each trial starts a new host with two readers and either one or four writers on the same CPU budget. The order alternates by round. The client checks the connection count, warms up on separate keys and verifies every changed and unchanged row through a separate database connection. A conflict invalidates the trial; there are no retries.

```
jq -r 'select(.type == "pool") | [.round,.writer_connections,.requests_per_second,.p50_us,.p95_us] | @tsv' .hum/service-bench.jsonl
```

Compare writer counts on the same machine. These are independent updates, not simultaneous edits to one row, six-request CRUD cycles or a comparison to a differently sized Gin or Axum pool.

## Compare native writes with and without competing reads {#native-batch}

Does grouping four known writes change throughput or latency when writers queue? This Hum-only benchmark compares four `db.execute` calls with one `db.execute_batch` call containing [the same four writes](sql.html#pipeline). Both routes bind the same parameters to the same SQL, increment four consecutive counters by 1, 2, 3 and 4, check every affected-row count and return an empty `204` after **one serializable commit**. The driver runs a write-only rotation, then repeats the comparison with twice as many clients sending equal numbers of reads and writes.

**Batching helped writes, but not every read.** In the [alpha.22 run](https://github.com/Hardt-LLC/hum/actions/runs/51024939539), batching increased mixed throughput in all six rounds for each pool. With three dedicated writers, write p95 fell 22.14% while read p95 rose 6.06%. With [two shared sessions](native.html#burst), write p95 fell 14.16% and read p95 fell 2.72%. If readers have a latency target, compare their own p95 rather than the combined figure.

With 16 clients alternating reads and writes, here is how each four-session pool behaved. Rates are median requests per second across six rounds, counting both reads and writes. Percentages are median changes within each round, not ratios of the displayed medians.

- **One writer, three readers:** 1,805 with four calls and 2,035 with one batch. Throughput rose 13.14% and overall client p95 fell 11.19%.
- **One writer, one reader, two shared:** 2,039 and 2,176. Throughput rose 8.98% and overall p95 fell 13.00%. With batching, median read p95 was 11.44 ms.
- **Three writers, one reader:** 2,006 and 2,223. Throughput rose 10.56% and overall p95 fell 11.84%. With batching, median read p95 was 13.09 ms. Read p95 was higher than with four calls in five of six rounds.

**Writes alone.** With eight clients and two shared sessions, batching raised throughput in five of six rounds. The median paired change was 11.86% higher throughput and 7.39% lower client p95. In [alpha.21](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.21), batching cut throughput by 18.32% on the same workload. Native batches now [reuse prepared statements](native.html#postgres). The releases ran on different VMs: these are two comparisons of methods, not a measured speedup between releases. Neither test covers a remote database or concurrent edits to the same row.

Download [batch-bench.jsonl](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.22/batch-bench.jsonl) and [batch-runner.txt](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.22/batch-runner.txt) to inspect the 72 trials. To run the experiment in a checkout:

```sh
./hum build bench/batch/app
bash bench/batch/bench.sh smoke > .hum/batch-smoke.jsonl
bash bench/batch/bench.sh run > .hum/batch-bench.jsonl
```

Use `smoke` to check correctness on a local Docker Engine (including macOS with Linux/amd64 support). Only `run` is for measurements: native x86-64 Linux, local amd64 Docker, CPUs 0 and 1 available. Request counts below are **per trial**, not per client.

- **`smoke`:** One round. Write-only uses four clients and four warm-up requests; mixed uses eight clients and 16 warm-up requests. Each trial measures 16 requests.
- **`run`:** Six rounds. Write-only uses eight clients; mixed uses 16. Each trial warms up with 64 requests and measures 1,024.

No host PostgreSQL, Node install or port mapping is needed. HTTP stays on private loopback; PostgreSQL accepts only Unix sockets in a disposable Docker volume. The runner builds the locked client image on demand. Database data and trial containers are removed on exit.

Each trial starts a fresh eight-worker listener with native timing and four database sessions. `strict` has one writer and three readers (`--postgres 4 --readers 3`). `elastic` adds `--burst 2`: one dedicated writer, one reserved reader and two reader sessions that can also write. `fixed` has three writers and one reader (`--postgres 4 --readers 1`). Before timing, the auditor checks session names and transport, then holds a table lock and observes which sessions actually wait on reads and writes. In elastic mode it also reverses which class arrives first, checking that both `hum-native-flex` sessions can serve either class and the reserved reader is never used for writes.

Before timing, a successful write must change all four rows under serializable isolation. A second request misses its fourth key and must return `409` without changing the first three. The driver reseeds the table, separates each client's write range with untouched rows and moves each write to a fresh quartet. After warm-up and again after measurement, an independent session checks **every key and value**. Conflicts, incomplete responses or changed database sessions invalidate the run. There are no client retries.

- **`four-counter-updates`:** Every closed-loop client sends only writes. The write-only client counts, key layout, request counts and six-case rotation are unchanged from alpha.21.
- **`mixed-read-write`:** Each client alternates one write and one `GET /counters/:first`. Neighbors start with opposite verbs and read the quartet their partner writes at the same step; neither waits for the other. The GET selects four ordered IDs and values from PostgreSQL. The response must contain the requested keys, all at zero **or** all at their committed values `(1, 2, 3, 4)`. A read started after the write was acknowledged must see the new values; a read completed before the write was issued must see zeros. A torn quartet fails even if the final database audit would pass. Untimed reads also verify the seeded snapshot and the committed snapshot after the rollback probe.

`run` places the listener on CPU 0 and the client and database on CPU 1. Each workload has its own six-round rotation: each method/pool combination occupies every position once and follows each other combination once within rounds. Setup, audits and warm-up are not timed. Compare methods **within the same workload, pool and round**, or compare pools with the method held fixed. The two workloads differ in both request mix and client count; their difference does not isolate the cost of reads or measure conflicting writers.

Save stdout as JSONL. `environment` records the load for each workload, executable and driver hashes, pinned images, database settings and CPU placement. Each `trial` records the workload, round, method, pool, checked sessions, lock observations and request/mutation counts. `operations.write` and (for mixed trials) `operations.read` report per-kind counts, throughput and nearest-rank p50/p95/p99 client latencies. Per-kind throughput uses the **same elapsed wall time** as total throughput; it is a contribution to the mixed rate, not an isolated read or write speed. `pool_wait_p95_us` comes from the native timing header, not the client latency distribution. `read_snapshots.before` and `.after` count validated quartets observed before and after their writes.

```sh
jq -es --arg mode run -f bench/batch/evidence.jq .hum/batch-bench.jsonl
jq -r 'select(.type == "trial" and .workload == "mixed-read-write") | [.round,.method,.pool,.requests_per_second,.operations.read.p95_us,.operations.write.p95_us] | @tsv' .hum/batch-bench.jsonl
```

Publish only a successful native `run` with the raw JSONL, source revision and runner details. The final `pass` must account for 72 trials, 18,432 measured reads, 55,296 measured writes and 221,184 measured row mutations. Smoke checks 12 trials, 48 reads, 144 writes and 576 mutations; use `--arg mode smoke` to validate it, not to publish timings. A missing `pass`, failed evidence check or nonzero runner exit invalidates the file. The alpha.21 figures above do not establish a result for mixed traffic.

## Measure native SQL separately {#native-sql}

After each Hum pool pair, the script creates another empty database and starts the **same Rattle executable** with `--hum-native 1 --postgres`. The client checks that the server owns exactly one local PostgreSQL session. The CRUD, list and HTML workloads, CPU placement, durability settings and response checks stay the same. The client still uses TCP to audit committed rows. The server uses a Unix socket, one shared connection and no Node host. It closes a persistent HTTP connection after 128 requests. These differences make this a separate deployment measurement, not part of the rotated TCP comparison.

```
jq -r 'select(.type == "native-sql") | [.round,.scenario,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

The next trial starts `/bench/app --hum-native 8 --postgres 3 --readers 2` on a fresh database named `native`. Eight HTTP workers share one writer and two reserved readers. This matches the database connection limits, workload, CPU placement and memory limits of hosted Hum, Gin and Axum, **not** their transport or scheduling: split native uses a Unix socket instead of TCP and always follows single-connection native, outside the four-server rotation.

Before timing and after each measured scenario, the separate audit session checks `pg_stat_activity` for exactly two `hum-native-reader` sessions and one `hum-native-writer`, all over the Unix socket, with no other client sessions besides the auditor. The `hum_native_split` environment field records the configured budget. Each round (including smoke) adds three `native-split` rows for `hum-split`: CRUD, list and SSR. Each records the observed reader and writer counts and database transport. Compare those rows to `trial` rows for the same scenario and round, not to `pool` or `paired` rows:

```
jq -r 'select((.type == "native-split" or .type == "trial") and .scenario == "postgres-list") | [.round,.framework,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

## Separate checkout, statement and commit time {#diagnostics}

Each round runs the current split-pool listener again on fresh databases, once over a Unix socket and once over TCP, with [native timing](native.html#timing) enabled. These `timing` rows are **not** part of the four-server rotation or the paired comparison. The driver checks every measured response for acquisition, SQL and commit timings. For example, inspect the update in each CRUD cycle:

```sh
jq -r 'select(.type == "timing" and .scenario == "postgres-crud") | .operations.update as $u | [.framework,.round,$u.p95_us,$u.server_timing.pool.p95_us,$u.server_timing.sql.p95_us,$u.server_timing.commit.p95_us] | @tsv' .hum/service-bench.jsonl
```

The columns are deployment, round, client p95, checkout p95, statement p95 and commit p95 in microseconds. A worker holding a connection through a slow commit can make other workers wait. The percentiles can come from different requests: do not sum or subtract them to estimate another phase. Time before dispatch and sending the HTTP reply is outside all three phases.

When a baseline is supplied, both versions of the **single-session** Unix listener also run with timing enabled. They alternate first position over four rounds, using a fresh database for each run. Filter `timing` rows by `framework == "hum-native"` and `revision` (`baseline` or `candidate`). Check `operations.list.server_timing` for the list query. These extra 24 rows in a measurement (six in smoke) help distinguish statement time from commit time. They are excluded from the performance verdict. Earlier release artifacts do not include this breakdown.

## Compare two Hum revisions {#paired}

The benchmark workflow checks out the shipped [alpha.22 revision](https://github.com/Hardt-LLC/hum/tree/ef075925d55d630a0c35a79cd191bd400cbc22be) and builds the same SQL app and codec probe at both revisions. It measures both versions on the same machine and PostgreSQL cluster with fresh databases, switching which revision goes first by round. Each pair uses the same client, workload, installed dependencies, CPU placement and durability checks.

Compare like deployments: hosted, one-worker single-connection Unix (`hum-native`), eight-worker split Unix (`hum-split`) or eight-worker split TCP (`hum-tcp`). Each split revision starts on a fresh `native` database. The driver checks for exactly two named readers and one named writer on the expected transport. TCP trials also verify those roles under contention.

The four-server TCP rotation spans four rounds so each contender occupies every position once. Revision pairs stay in the first three rounds to preserve the two-of-three regression rule. Both split transports track throughput and p95 for CRUD, list and SSR. These rows are not additional Gin or Axum trials, and the baseline is not a set of old timings from another VM.

To reproduce, build `bench/service/app` in both trusted checkouts and pass the absolute path of the older checkout in `HUM_BENCH_BASELINE` when running the current script. The `baseline` record identifies its commit and executable digest. The `paired` rows record the version, transport, position, throughput and latency for each of CRUD, the JSON list and the HTML board.

```
HUM_BENCH_BASELINE="$HOME/hum-prior" bench/service/bench.sh run > .hum/paired.jsonl
jq -r 'select(.type == "paired") | [.framework,.scenario,.round,.revision,.requests_per_second,.p95_us] | @tsv' .hum/paired.jsonl
```

## Read the regression verdict {#regression}

On pushes to `main` that change measured code, the job summary compares each scenario and deployment separately. There are 27 metrics: 24 for HTTP service workloads, two for the codec and one for SQLite. For each matched pair it computes `100 × (candidate − baseline) / baseline`. A throughput drop of **at least 10%**, or a p95 increase of **at least 10%**, triggers a warning only when the same metric crosses its limit in at least **two of three** rounds. Codec decode and encode use the same rule for increases in nanoseconds per operation. SQLite query time needs **six of ten** matched batches. The threshold is inclusive and uses unrounded values. The table shows the median **of the paired changes**, not the change between independent medians. One outlier cannot trigger a warning. This is a review signal, not a statistical guarantee; inspect the raw pairs and rerun close calls.

A normal measurement warns without blocking. To use the verdict as a release gate, choose **enforce** when dispatching `measure`:

```
gh workflow run benchmark.yml --ref BRANCH -f profile=measure -f enforce=true
```

A smoke run checks evidence completeness but never gives a performance verdict, even with enforcement enabled. A failed producer, missing pair, wrong baseline, malformed timing or incomplete workload fails either profile and invalidates the comparison. The workflow still publishes its report and available raw files. The separate native counter job is not a revision comparison.

## Read service evidence {#service-results}

The [alpha.22 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.22) includes the raw trials, ranges and checksums from the [Linux run](https://github.com/Hardt-LLC/hum/actions/runs/51024939539). Each server shared one CPU with the [same TLS 1.3 and SCRAM connector](#authenticated) and had one PostgreSQL writer and two readers. Eight clients sent requests over loopback. The figures below are medians of four rounds, not pooled results or production capacity estimates.

- **CRUD:** Native Hum served 2,269 requests per second at 6.93 ms client p95, Axum 2,172 at 7.01 ms, Gin 2,057 at 7.45 ms and hosted Hum 1,629 at 9.73 ms. Native Hum led in throughput in all four rounds. Axum had lower p95 in two. A CRUD cycle took six requests.
- **JSON list:** Native Hum served 2,732 requests per second at 4.59 ms p95, Axum 2,377 at 5.16 ms, Gin 2,233 at 5.11 ms and hosted Hum 1,775 at 6.88 ms. Native Hum led in three rounds. In the other round Axum served 2,137 requests per second to native Hum’s 2,062.
- **HTML board:** Native Hum served 2,877 requests per second at 4.57 ms p95, Axum 2,522 at 4.70 ms, Gin 2,346 at 4.83 ms and hosted Hum 1,708 at 7.10 ms. Native Hum led in throughput in three rounds but ranged from 2,165 to 3,129 requests per second. Axum had lower p95 in three rounds despite its higher median.

**Direct TCP control.** Without the connector, Axum led CRUD throughput in all four rounds. Its median was 2,729 requests per second, followed by native Hum at 2,660, Gin at 2,588 and hosted Hum at 1,965. Only native Hum used passwordless [isolated loopback](native.html#postgres-tcp). The difference between rotations does not isolate the cost of encryption.

**Changes since alpha.21.** Ordinary CRUD got slower in all three [matched pairs](#paired) for both the native TCP listener and the Node host. Median paired changes were 4.96% lower throughput and 8.65% higher p95 for native TCP, 4.20% lower throughput and 5.35% higher p95 for hosted Hum. None of the 27 metrics crossed the [warning threshold](#regression) often enough to trigger a warning. These comparisons use the same app and one writer on both versions. The [batch experiment](#native-batch) compares two ways of issuing four writes within one version.

**Where time went.** In [separate diagnostic trials](#diagnostics), the median TCP update p95 was 2.87 ms to acquire the writer, 0.40 ms for SQL and 0.86 ms for commit. These percentiles can come from different requests. They do not add up to a request p95 or establish why CRUD slowed down.

**Native PostgreSQL promotion.** Two native listeners acknowledged 228,550 writes in 450 seconds. After the primary stopped, both write probes returned `503`. The standby contained all pre-cutover receipts. After [promotion and an explicit restart](operations.html#native-failover), the listeners ran for another 450 seconds. The final audit matched all 470,513 acknowledged writes. The database servers shared a Docker host, and load paused during cutover. This was not automatic failover. See `native-failover.jsonl`.

**Hosted PostgreSQL restart.** In a separate [database crash drill](operations.html#postgres-drill), eight clients wrote 2,216,495 receipts and checked each through the opposite host over 900 seconds of load. Both hosts stayed live but refused writes during the outage. The interrupted insert ran once and left no receipt. The replacement committed writes during readiness withdrawal, after listener close and after the old host exited. An independent audit matched all 2,216,502 acknowledged receipt IDs including probes. See `postgres-recovery.jsonl`.

**Hosted SQLite recovery.** A [900-second drill](operations.html#drill) completed 1,029,614 requests with eight clients. Recovery including a new write took 412 ms after worker loss and 2,075 ms after storage interruption. The final counters matched all 514,810 acknowledged writes. Neither interrupted request was replayed. See `recovery.jsonl`.

Filter `service-bench.jsonl` by `type`. The four-server rotations use `authenticated` for the shared connector and `trial` for direct TCP (48 rows each in measure, 12 each in smoke). Use `pool` for writer scaling, `native-sql` for single-connection native and `native-split` for the split Unix pool. With a baseline, `timing` has 48 rows in measure and 12 in smoke, half for the two single-session revisions and half for the current split pools. The `paired` rows compare the two revisions across four deployments (72 in measure, 24 in smoke).

With a baseline, the `adapter` rows isolate the SQLite query and JSON result path. Both versions read the same 16 rows from an in-memory database in one Node process. The harness alternates the order of execution, discards four warm-up batches and reports nanoseconds per query for ten batches of 100. It checks the exact JSON result outside each timed batch. These times exclude HTTP, process communication, disk and transaction setup.

For a narrower measurement, build `./hum build bench/service/codec` and run `./hum worker bench/service/codec`. It checks a 16-row JSON round trip, then times decoding and encoding separately over five batches of 100 operations. The medians include allocation and dropping the decoded rows or encoded string, not the database, process communication or HTTP. The service artifact includes this output as `codec.txt`. See [request timings](operations.html#timing) to separate SQL calls and finalization on a running server.

The environment record in `service-bench.jsonl` identifies image IDs/digests, executable hashes, Node and driver versions, CPU placement, limits and load. HTTP trial rows identify the framework, scenario, round and position. Throughput counts **HTTP requests**, not CRUD cycles. The aggregate p50, p95 and p99 are nearest-rank **microseconds per HTTP request**, including body consumption and validation; `operations` breaks these out by CRUD step. Compare one scenario at a time and retain the individual trials:

```
jq -r 'select(.type == "trial" and .scenario == "postgres-crud") | [.round,.framework,.requests,.requests_per_second,.p95_us] | @tsv' .hum/service-bench.jsonl
```

For hosted evidence, open [Compare HTTP servers](https://github.com/Hardt-LLC/hum/actions/workflows/benchmark.yml), choose **Run workflow**, select the branch and choose `measure` (or `smoke` to check correctness only). Or dispatch and download with GitHub CLI, substituting the revision and successful run ID:

```
gh workflow run benchmark.yml --ref BRANCH -f profile=measure
gh run list --workflow benchmark.yml --branch BRANCH
gh run download RUN_ID -n service-benchmark -D results/service
gh run download RUN_ID -n http-benchmark -D results/native
gh run download RUN_ID -n batch-benchmark -D results/batch
gh run download RUN_ID -n recovery-drill -D results/recovery
gh run download RUN_ID -n postgres-recovery-drill -D results/recovery
gh run download RUN_ID -n native-failover-drill -D results/recovery
```

`results/service/` contains `service-bench.jsonl`, `codec.txt`, `runner.txt` (revision, run URL, kernel, CPU, memory and storage), `regression.md` (the job summary) and `regression.json` (verdict, revisions, policy, per-pair values and deltas, warnings or evidence errors). Only a successful measurement produces `completed.sha256`, the checksums of the three raw files. Attach the reports, checksums and raw evidence to a release. `results/native/` contains `http-bench.jsonl` and its own `runner.txt`. `results/batch/` contains `batch-bench.jsonl` and a separate `runner.txt` with the checked listener’s SHA-256. Compare it with `app_sha256` in the environment record.

In `results/recovery/`, check that `recovery.jsonl`, `postgres-recovery.jsonl` and `native-failover.jsonl` each end with a `pass` record. The [native failover drill](operations.html#native-failover) promotes a standby; the hosted PostgreSQL drill restarts the same database. The jobs may use different VMs.

To re-evaluate a **completed** service artifact locally, run `node bench/service/regression.mjs measure results/service --enforce` (substitute `smoke` for a smoke artifact). This rewrites the two reports, not the raw evidence. Exit status is `0` for valid evidence with no enforced regression, `1` for an enforced regression and `2` for invalid evidence. When using release assets, copy `service-runner.txt` to `runner.txt` in the service directory first. A missing completion file or mismatched checksum invalidates the evidence even when every row parses. No service timings are claimed without a completed measurement and its raw artifact.

## Run the native counter baseline {#run}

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

## What the native counter holds constant {#method}

Each server is a `linux/amd64` executable. Hum runs the proved `examples/native` binary with `--hum-native`. Its target requests Rattle `o3 = True`; upstream's [release rule](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/bazel/rules.bzl) passes `-O3` and permits fallback to fewer optimizations. This is the deployable Hum example, not a separately tuned route implementation. Gin 1.11.0 uses Go 1.25.7's ordinary optimized build, release mode and no logging middleware. Axum 0.8.8 uses Rust 1.93.1, Tokio 1.49.0 and `cargo build --release --locked`. Each handler serializes a numeric count; none serves a prebuilt response. The Dockerfile pins image digests. Go module versions and checksums and the Rust dependency lock are in `bench/http/`.

One container runs a single server at a time, pinned to CPU 0. The same Go client runs on CPU 1. They share a two-CPU quota and a 512 MiB memory limit, with no swap allowance above that limit. Both Go processes use `GOMAXPROCS=1`; Tokio uses one worker thread. A fresh server starts for each trial. The order rotates: Hum/Gin/Axum, Gin/Axum/Hum, then Axum/Hum/Gin. Startup, readiness and warm-up are outside the measured interval.

Each client connects over IPv4 loopback, issues one HTTP/1.1 request at a time and consumes the entire response before sending another. The check requires status `200`, JSON content type and exactly the byte `0`. There are no redirects, automatic retries, cookies, TLS, compression or pipelining. Every client opens a new socket after 64 requests, below the Hum listener's per-connection cap. New sockets start the measured phase, and connection setup counts toward the first request's latency. With the defaults there are exactly 2,048 measured TCP connections per server per round.

## Read the native measurements {#results}

The first JSON line records the UTC time, Docker engine version and architecture, image ID, server binary hashes, limits and workload. Each subsequent line gives the framework, round, position, completed request and connection counts, measured seconds, requests per second, and nearest-rank p50, p95 and p99 in **microseconds**. A p99 of 500 means at least 99% of requests in that trial completed within 0.5 ms. The clock includes the response body read and validation; throughput uses elapsed wall time for the entire batch.

Read all trials before summarizing. For example, with `jq` installed this prints one tab-separated row per trial, in run order:

```
jq -r 'select(.framework) | [.framework,.round,.requests_per_second,.p50_us,.p95_us,.p99_us] | @tsv' .hum/http-bench.jsonl
```

Compare medians across rounds for the same framework and workload, keeping the individual rows. The median of the per-round p99s is **not** the p99 of all pooled requests. Save the raw JSON lines and note the machine, physical CPU, Docker configuration, source revision and whether execution was emulated. The `platform` field reports the guest binary target; an Arm Docker engine runs **all** the amd64 binaries under emulation. Those numbers are not native x86-64 results. Never mix rows across architectures or compare an emulated Hum result with a host-native Go or Rust result.

The [GitHub Actions benchmark](https://github.com/Hardt-LLC/hum/actions/workflows/benchmark.yml) runs on an x86-64 Ubuntu VM. It uses `bench/http/bench.sh run -warmup 4096 -requests 32768` for three rotating rounds. Download the `http-benchmark` artifact for the trial data and runner details.

In the [alpha.22 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.22), median throughput on this route was 45,826 requests per second for Axum, 45,762 for native Hum and 25,346 for Gin. The ranges for Axum (45,316–46,455) and native Hum (45,240–46,011) overlap. The counter ran on a different VM from the [PostgreSQL comparison](#service-results). Compare servers within this run, not absolute rates across releases or workloads.

## Limits of the native baseline {#limits}

This is a closed-loop, single-server-CPU test of one small, read-only JSON route. The client backs off naturally when responses slow; it does not model independent arrivals or measure queueing under a fixed offered rate. The client itself can limit throughput. CPU affinity keeps the two processes off the same logical CPU but cannot eliminate shared caches, other tenants, VM scheduling or power management. Run on an idle machine and report spread, not a blanket ranking of frameworks.

There is no authentication, database, worker pool, request logging, reverse proxy or external network in this workload. It does not measure hosted Hum, write contention or slow clients. To remove the dedicated measurement image, run `bench/http/bench.sh clean`. The container already removed itself. Remove `.hum/http-bench.jsonl` separately if you no longer need the measurements; shared Docker base layers, build caches and the Hum build are left intact.
