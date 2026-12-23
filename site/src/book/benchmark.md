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

**A faster write can mean a slower read.** In the [alpha.27 run](https://github.com/Hardt-LLC/hum/actions/runs/51305942540), 16 clients alternated reads and writes. With three dedicated writers, batching lowered write p95 in all six rounds but raised read p95 in five. With [two shared sessions](native.html#burst), write p95 fell in five rounds and read p95 fell in four.

We compared one batch with four calls within each round, then took the median of those six percentage changes. Throughput counts reads and writes together.

- **One writer, three readers:** Throughput rose 12.60%, write p95 fell 2.85% and read p95 fell 4.89%.
- **One writer, one reader, two shared:** Throughput rose 7.00%, write p95 fell 9.23% and read p95 fell 2.56%.
- **Three writers, one reader:** Throughput rose 7.23%, write p95 fell 23.71% and read p95 rose 11.85%.

**Why pair the rounds?** With one writer, batching increased throughput in four rounds but lowered write p95 in only three. Its rate ranged from 1,678 to 2,076 requests per second. Check the individual pairs before treating a median improvement as a reliable trade.

**Writes alone.** With eight clients and one writer, batching improved both measurements in all six rounds. The median paired change was 15.11% higher throughput and 13.21% lower write p95. The mixed workload uses twice as many clients, so the difference does not isolate the cost of adding reads.

Download [batch-bench.jsonl](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.27/batch-bench.jsonl) and [batch-runner.txt](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.27/batch-runner.txt) to inspect the 72 trials. To run the experiment in a checkout:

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

Publish only a successful native `run` with the raw JSONL, source revision and runner details. The final `pass` must account for 72 trials, 18,432 measured reads, 55,296 measured writes and 221,184 measured row mutations. Smoke checks 12 trials, 48 reads, 144 writes and 576 mutations; use `--arg mode smoke` to validate it, not to publish timings. A missing `pass`, failed evidence check or nonzero runner exit invalidates the file.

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

## Separate checkout, SQL, application and commit time {#diagnostics}

Each round runs the listeners again on fresh databases with [native timing](native.html#timing) enabled. These `timing` rows are **not** part of the four-server rotation or the paired comparison. The driver requires checkout, SQL, commit and application timings on every measured response from both revisions. For example, inspect the update in each CRUD cycle:

```sh
jq -r 'select(.type == "timing" and .scenario == "postgres-crud") | .operations.update as $u | [.framework, (.revision // "candidate"), .round, $u.p95_us, ($u.server_timing | .pool.p95_us, .sql.p95_us, .commit.p95_us, (.app.p95_us // "n/a"), (.outside.p95_us // "n/a"))] | @tsv' .hum/service-bench.jsonl
```

The columns are deployment, revision, round, then six p95s in microseconds: client, checkout, SQL, commit, application and time outside dispatch. A slow commit can keep other workers waiting. Application time covers dispatch outside checkout and SQL, including response construction but not commit or network writes. Before sorting, the driver subtracts the four server intervals from the client interval **for the same request**. The remainder includes waiting for the listener, HTTP transport and client validation. It is not a pure queue measurement. Do not subtract or add percentiles: they can describe different requests.

With a baseline, both revisions of the single-session Unix listener (`hum-native`) and split TCP listener (`hum-tcp`) alternate first position over four rounds. Inspect `operations.list.server_timing` for JSON and `operations.render.server_timing` for HTML. The split Unix listener (`hum-split`) runs once per round on the candidate, with no `revision` field. When reading archived data from before alpha.25, a missing `app` phase means it was not measured, not that it took zero time.

## Compare two Hum revisions {#paired}

The workflow reads [bench/service/baseline](https://github.com/Hardt-LLC/hum/blob/main/bench/service/baseline), the shipped [alpha.27 revision](https://github.com/Hardt-LLC/hum/tree/372c3dc2b5de1970ffdadb67968c31c7a9d16b66), and builds the SQL app and codec probe at both revisions. The [source check](https://github.com/Hardt-LLC/hum/blob/main/bench/service/check-app.sh) permits one change: the candidate uses [explicit text bindings](sql.html#typed-writes) for the note insert and update. SQL, handlers, migrations and data stay the same. These pairs measure both the framework and that opt-in change, not an automatic speedup for existing callers. The two versions run on the same machine and PostgreSQL cluster with fresh databases, switching which revision goes first by round. Each pair uses the same client, workload, installed dependencies, CPU placement and durability checks.

Compare like deployments: hosted, one-worker single-connection Unix (`hum-native`), eight-worker split Unix (`hum-split`) or eight-worker split TCP (`hum-tcp`). Each split revision starts on a fresh `native` database. The driver checks for exactly two named readers and one named writer on the expected transport. TCP trials also verify those roles under contention.

The four-server TCP rotation spans four rounds so each contender occupies every position once. Revision pairs stay in the first three rounds to preserve the two-of-three regression rule. Both split transports track throughput and p95 for CRUD, list and SSR. These rows are not additional Gin or Axum trials, and the baseline is not a set of old timings from another VM.

To investigate [the earlier CRUD warnings](https://github.com/Hardt-LLC/hum/issues/44), two additional series run the hosted and single-session services. `replay` compares the [alpha.26 reference](https://github.com/Hardt-LLC/hum/blob/main/bench/service/reference) against alpha.27. `control` compares two separate launches of the **same alpha.27 binary**. Each half uses a new database, server and client. Order alternates across three rounds. Both series report paired CRUD throughput, p95 and p99 changes separately from the release verdict. Look at the hosted queue and worker times separately; neither series proves what caused a delay in an earlier run.

To reproduce, make separate trusted checkouts of the commits in `bench/service/baseline` and `bench/service/reference`. Build `bench/service/app` in all three checkouts. The `baseline` record identifies both historical commits and binaries. Only `paired` rows measure the candidate against the baseline.

```
HUM_BENCH_BASELINE="$HOME/hum-prior" HUM_BENCH_REFERENCE="$HOME/hum-reference" \
  bench/service/bench.sh run > .hum/paired.jsonl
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

**Axum led CRUD in all four rounds. Native Hum led JSON lists and HTML boards in three rounds each.** The [alpha.27 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.27) includes raw trials, ranges and checksums from the [Linux run](https://github.com/Hardt-LLC/hum/actions/runs/51305942540).

Each server shared one CPU with the [same TLS 1.3 and SCRAM connector](#authenticated) and used one PostgreSQL writer and two readers. Eight clients sent requests over loopback. Rates and client p95s are medians of four rounds, not pooled results or production capacity estimates.

- **CRUD:** Axum served 3,665 requests per second at 4.10 ms p95, Gin 3,600 at 4.27 ms, native Hum 3,557 at 4.47 ms and hosted Hum 2,954 at 5.52 ms. A CRUD cycle took six requests.
- **JSON list:** Native Hum served 5,669 requests per second at 2.38 ms p95, Axum 5,332 at 2.34 ms, Gin 4,941 at 2.56 ms and hosted Hum 3,893 at 3.68 ms. Axum had the lowest median p95.
- **HTML board:** Native Hum served 6,198 requests per second at 2.24 ms p95, Axum 5,403 at 2.40 ms, Gin 5,274 at 2.39 ms and hosted Hum 3,782 at 3.65 ms. Native Hum ranged from 4,018 to 7,056 requests per second.

**Direct TCP control.** Gin served 4,410 CRUD requests per second at 3.62 ms p95, Axum 4,397 at 3.54 ms, native Hum 3,874 at 4.23 ms and hosted Hum 3,438 at 4.95 ms. Only native Hum used passwordless [isolated loopback](native.html#postgres-tcp). The two rotations do not isolate the cost of encryption.

**No warnings against alpha.26.** None of the 27 metrics in the [separate revision comparison](#paired) met the [warning rule](#regression). Single-session Unix CRUD throughput fell 0.82% and p95 rose 1.69%. Hosted CRUD p95 fell 1.65%. The split TCP listener gained 0.29% in throughput and its p95 fell 0.69%. See [regression.json](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.27/regression.json) for all pairs and [codec.txt](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.27/codec.txt) for the separate JSON probe.

**Did the three earlier warnings repeat?** No. The alpha.25 and alpha.26 application hashes matched the original run. In the replay, single-session throughput fell 0.62%, its p95 fell 0.83% and hosted p95 rose 1.07%. Comparing alpha.26 with itself gave a 0.49% throughput drop, a 0.02% p95 increase and a 0.43% hosted p95 increase, respectively. The runner changed from AMD EPYC to Intel Xeon and hosted pairs now check reader and writer locks before timing. The replay used neither alpha.27 application code nor its hosted writer optimization. It cannot explain [the earlier stalls](https://github.com/Hardt-LLC/hum/issues/44#issuecomment-7989200300).

**Where to look.** For hosted updates, the median queue p95 went from 3,731 to 4,008 microseconds and worker p95 from 923 to 941 across the three alpha.26 and alpha.27 pairs. In four [separate diagnostic rounds](#diagnostics) on the single-session listener, median update SQL p95 went from 286 to 285 microseconds, commit from 211 to 212 and time outside dispatch from 3,605 to 3,586. That last interval includes waiting, HTTP and client work. The percentiles cannot be added to reconstruct a request.

**Native PostgreSQL promotion.** Two native listeners acknowledged 228,235 writes in 450 seconds. After the primary stopped, both write probes returned `503`. The standby contained all pre-cutover receipts. After [promotion and an explicit restart](operations.html#native-failover), the listeners ran for another 450 seconds. The final audit matched all 468,277 acknowledged writes. Both database servers shared a Docker host, and load paused during cutover. This was not automatic database failover. See `native-failover.jsonl`.

**Hosted PostgreSQL restart.** In a separate [database crash drill](operations.html#postgres-drill), eight clients wrote 1,850,647 receipts and checked each through the opposite host over 900 seconds of load. Both hosts stayed live but refused writes during the outage. The interrupted insert ran once and left no receipt. The replacement committed writes during readiness withdrawal, after listener close and after the old host exited. An independent audit matched all 1,850,654 acknowledged receipt IDs including probes. See `postgres-recovery.jsonl`.

**Hosted SQLite recovery.** A [900-second drill](operations.html#drill) completed 1,988,880 requests with eight clients. Recovery including a new write took 414 ms after worker loss and 2,340 ms after storage interruption. The final counters matched all 994,443 acknowledged writes. Neither interrupted request was replayed. See `recovery.jsonl`.

Filter `service-bench.jsonl` by `type`. The four-server rotations use `authenticated` for the shared connector and `trial` for direct TCP (48 rows each in measure, 12 each in smoke). Use `pool` for writer scaling, `native-sql` for single-connection native and `native-split` for the split Unix pool. With a baseline, `timing` has 60 rows in measure and 15 in smoke: both revisions over single-session Unix and split TCP, plus the current split Unix listener. The `paired` rows compare the two revisions across four deployments (72 in measure, 24 in smoke).

For the two deployments that triggered earlier warnings, filter `replay` and `control` separately (36 rows per series in measure, 12 in smoke). Match the framework, scenario and round. Compare `reference` with `baseline` for the replay and `A` with `B` for the control. The `service_controls` section of `regression.json` summarizes CRUD only. Do not mix these rows into `paired` or subtract control changes from the verdict.

With a baseline, the `adapter` rows isolate the SQLite query and JSON result path. Both versions read the same 16 rows from an in-memory database in one Node process. The harness alternates the order of execution, discards four warm-up batches and reports nanoseconds per query for ten batches of 100. It checks the exact JSON result outside each timed batch. These times exclude HTTP, process communication, disk and transaction setup.

For a narrower measurement, build `./hum build bench/service/codec` and run `./hum worker bench/service/codec`. It checks a 16-row JSON round trip, then times decoding and encoding separately over five batches of 100 operations. The medians include allocation and dropping the decoded rows or encoded string, not the database, process communication or HTTP. `codec.txt` starts with the executable hashes and six detector samples. Twelve additional runs compare fresh launches of each binary against itself in alternating order. Check `codec_controls` in `regression.json` for the paired differences. A large same-binary difference warns that the runner itself is variable; it never overrides a detector warning. See [request timings](operations.html#timing) to separate SQL calls and finalization on a running server.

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

In the [alpha.27 release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.27), median throughput on this route was 85,628 requests per second for native Hum, 84,709 for Axum and 62,444 for Gin. The ranges for native Hum (85,500 to 86,740) and Axum (84,613 to 85,936) overlapped. The counter ran on a different VM from the [PostgreSQL comparison](#service-results). Compare servers within this run, not absolute rates across releases or workloads.

## Limits of the native baseline {#limits}

This is a closed-loop, single-server-CPU test of one small, read-only JSON route. The client backs off naturally when responses slow; it does not model independent arrivals or measure queueing under a fixed offered rate. The client itself can limit throughput. CPU affinity keeps the two processes off the same logical CPU but cannot eliminate shared caches, other tenants, VM scheduling or power management. Run on an idle machine and report spread, not a blanket ranking of frameworks.

There is no authentication, database, worker pool, request logging, reverse proxy or external network in this workload. It does not measure hosted Hum, write contention or slow clients. To remove the dedicated measurement image, run `bench/http/bench.sh clean`. The container already removed itself. Remove `.hum/http-bench.jsonl` separately if you no longer need the measurements; shared Docker base layers, build caches and the Hum build are left intact.
