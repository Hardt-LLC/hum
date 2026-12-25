# Logs, metrics and request IDs

Start with one client response. Match its ID to the server log, then use the time spent waiting for a worker to distinguish a busy queue from a slow handler.

## Trace a request {#trace}

Run the gateway from a full checkout. The flags turn on JSON logging and a Prometheus endpoint for this process. The example needs neither a database nor file storage for tracing.

```
HUM_LOG=1 HUM_METRICS=1 ./hum dev examples/gateway
```

In another terminal, compare the response body with the `X-Request-ID` header. Both contain the same 32 hexadecimal characters. Repeat the request to get a different ID.

```
base=http://127.0.0.1:4317
curl -i "$base/trace/example?view=short"
curl -i "$base/missing"
curl -fsS "$base/_hum/metrics"
```

The host generates the ID; a client cannot choose it with a header. The handler reads `req.request_id()` as an `Option<&str>`. A direct call to `Router::handle` or the [native listener](native.html) has no host ID. Do not treat an ID as a credential or include private data in it.

With request logging or [span export](#otlp) enabled, recorded requests also return `traceparent: 00-<traceId>-<spanId>-01`. Search by `requestId` for this exchange or by `traceId` across a trusted service chain. By default each request starts a new trace: `traceId` is the request ID and `spanId` is a fresh 16-digit hexadecimal ID. Inbound trace headers have no effect. With neither logging nor export there is no span header; `X-Request-ID` still works. No collector is required.

**Continuing a proxy trace is opt-in.** Only enable `HUM_TRUST_TRACEPARENT=1` in the **host service environment** behind a trusted tracing proxy. The proxy must discard public trace headers and write its own `traceparent` before authenticating to Hum. Do not enable this on the stock Caddy example, which forwards client headers. For an embedded host, use `createServer({command, args, proxy, log, trustTraceparent: true})`. This requires proxy authentication and either request logging or span export.

After proxy authentication Hum accepts one lowercase W3C version `00` header with nonzero trace and parent IDs. A valid parent supplies `traceId` and `parentSpanId` in the log, **never** `requestId` or the new `spanId`. Missing, duplicate, malformed and unsupported headers start independent traces without rejecting the application request. Client sampling flags cannot turn logging on or off; the response's `01` flag reflects local recording. Hum does not record or propagate `tracestate` or `baggage`.

## Identify a replica {#replicas}

Set `HUM_INSTANCE_ID=web-02` in this Node host's environment, or pass `instanceId: 'web-02'` to `createServer`. Choose a distinct, stable, **non-secret** name for each concurrently serving replica. The first character must be an ASCII letter or digit; the rest may also include `.`, `_` or `-`, up to 64 characters total. An invalid or empty value prevents startup. Leave it unset to omit it; Hum does not guess from a hostname, client header or request ID.

The same value appears as `instanceId` in structured host logs, `service.instance.id` on the OTLP resource, and one `hum_instance_info{instance_id="web-02"} 1` series on the private metrics endpoint. It is not returned in application headers. Setting the ID does **not** turn on any sink. Anyone with access to a sink can read it: never use credentials, account names or a fresh ID per request.

## Send completed spans to your collector {#otlp}

Nothing is exported by default, including in release mode. To send OTLP/HTTP JSON to a collector **you operate**, set its exact traces endpoint on the Node host. For example, with an OTLP HTTP receiver listening on the host's own loopback:

```
HUM_OTLP_TRACES_URL=http://127.0.0.1:4318/v1/traces ./hum dev examples/gateway
```

The embedded equivalent is `createServer({command, args, otlpTracesUrl: 'https://collector.example.org/v1/traces'})`. The exporter does not require `HUM_LOG` or `HUM_METRICS`. A remote collector requires HTTPS with a trusted certificate for its hostname. For a private CA, set `NODE_EXTRA_CA_CERTS` before starting Node. Plain HTTP is only accepted on loopback; `localhost` selects `127.0.0.1`. In a container, loopback means **that container**, not another service on its network. URLs cannot contain credentials, queries or fragments. Hum sends no authentication headers and never follows redirects; configure a private receiver accordingly.

One completed server span carries the trace, span and optional authenticated parent IDs, timestamps, method, outcome and local request ID. The response status is the one sent on the wire: a disconnected event stream can have `200`, while a disconnect before headers has no status attribute. Only logs and metrics use `499`. The span name is the method, not the request target. No URL, route capture, headers, caller identity, body or SQL is exported. Look up `hum.request_id` in the span attributes to match the local log. An upgrade completes at the handshake; an open event stream completes on close. Loopback probes and the enabled metrics endpoint do not generate export traffic.

Look at `hum.queue_ms` and `hum.worker_ms` on the server span, then `hum.sql_ms`, `hum.commit_ms` or `hum.rollback_ms` to see where worker time went. These are numeric milliseconds, not child spans; an absent attribute means the timing wasn't available at close, not a zero-duration operation. A client that disconnects while still waiting for dispatch reports `hum.queue_abandoned_ms` **instead** of `hum.queue_ms`. These fields also work when logs and metrics are off.

Export is best-effort: one POST at a time, at most 32 spans per batch and 128 queued or in flight. A full queue drops new spans. The receiver must return `200`, `Content-Type: application/json` and a JSON acknowledgement (`{}` for full success). An empty body is not an acknowledgement. Failed, timed-out or partially rejected batches are not replayed. A collector outage does not fail requests or withdraw readiness. Drain gives the remaining spans at most one second (less with a shorter shutdown timeout), then discards the remainder. Do not use spans as an audit ledger.

To check private CA trust and hostname rejection from a framework checkout, run `HUM_TEST_OTLP_TLS=1 node --test --test-name-pattern='OTLP HTTPS' tests/operations.test.mjs` with OpenSSL available. It uses temporary certificates and a loopback receiver, not a production collector.

## Read the timing {#timing}

`HUM_LOG=1` emits one JSON object per line on host stdout. Release mode already does this. Reserve worker stdout for the Hum protocol. Find the `request` event whose `requestId` matches the header.

`route`
: A matched pattern such as `/trace/:value`, never the value of a capture. A request without a matched pattern uses a short label such as `http`. Keep secrets out of registered literals.
`status`, `outcome` and `ms`
: HTTP status, result category (`success`, `redirect`, `client_error`, `server_error`, or `disconnected`), and elapsed milliseconds through response close. A disconnect before completion is recorded as `499`, including a forced shutdown of an event stream. An accepted WebSocket handshake is a `101` success; it is not timed for the lifetime of the socket. An SSE request remains open while subscribed.
`queueMs` and `workerMs`
: Time waiting for a worker, then time inside the exchange, including any snapshot refresh or database work. The session recheck between those stages is part of `ms`, not either stage. A session rejected at that point can have `queueMs` but no `workerMs`. Completed exchanges also report `queue` and `worker` in `Server-Timing`.
`queueAbandonedMs`
: Time from entering the worker queue until the connection closed without a dispatch timing. It does not count as a completed queue wait or show that the request executed. A caller that disconnects before entering the queue has no queue timing.
`statements` and `sessions`
: SQL calls made in the exchange and live document sessions at close. Sessions are not a count of signed-in accounts.
`sqlMs`, `finishMs` and `finishOperation`
: Total time waiting for SQL calls, including transaction start on the first call, then time waiting for the attempted `commit` or `rollback`. Both include communication with SQLite or PostgreSQL and are **inside** `workerMs`. The operation describes the attempt, not proof of a commit. A logged failed exchange includes timings available at response close; work that continues after a disconnect is not retroactively recorded. The host does not send these breakdowns as HTTP headers. A worker request that never calls the database has `statements: 0` and no SQL timings.

To see the difference, start `HUM_LOG=1 HUM_DATABASE=:memory: ./hum dev examples/ledger`. Submit a valid entry and then one that would overspend. Both perform SQL; only the first commits. An invalid type is rejected before the first call.

```
curl --json '{"memo":"Paper","cents":750}' "$base/entries"
curl --json '{"memo":"Over budget","cents":9500}' "$base/entries"
curl --json '{"memo":"Invalid","cents":"5"}' "$base/entries"
```

A large `queueMs` points to contention for a worker. A large `finishMs` points to transaction finalization, not the handler. The rest of `workerMs` includes Rattle work, serialization, worker communication and host-side preparation. It is not a CPU measurement.

WebSocket messages share the upgrade's request ID. They are not counted as separate HTTP requests. Host request logs omit account names, headers, query strings, SQL and bodies. Application logs, access logs from another proxy and client-side reporting need their own privacy review.

## Scrape a private server {#metrics}

`HUM_METRICS=1` reserves `GET /_hum/metrics` and `HEAD /_hum/metrics` on a hosted HTTP router. The endpoint uses the same host credentials and [request budget](security.html#quota) as the app, not Rattle route guards. Everyone admitted by the host can read it. Leave it off for untrusted audiences. A scrape does not count itself. Loopback health and readiness checks are excluded from request logs and metrics.

- `hum_http_requests_total` counts finished requests by method and status. Methods other than `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS` share `OTHER`. `hum_http_outcomes_total` counts the five log outcome categories.
- `hum_http_requests_in_flight` counts open requests, including event streams. `hum_http_admitted / hum_http_admission_limit` measures current HTTP application admission pressure. Reading a body, waiting for a worker, or processing a WebSocket message occupies a slot; an idle subscriber and the scrape itself do not. Slots are not database connections.
- `hum_http_queued` counts requests and socket messages waiting for a worker. A high admission count with an empty queue points elsewhere: check uploads, active transactions and response times before adding workers.
- `hum_http_request_duration_seconds` is the cumulative request histogram. `hum_http_stage_duration_seconds` uses the same buckets, with a fixed `stage` label: `queue`, `queue_abandoned`, `worker`, `sql`, `commit`, or `rollback`. Compare `queue` waits with `queue_abandoned` waits; callers who gave up before dispatch are not in the completed `queue` distribution. Each observed stage contributes at most once per HTTP request. SQL is total statement time, not per-query latency. Do not add nested stages to `worker`. Histograms have bucket, sum and count series; the unit is seconds, not the milliseconds used in spans and logs.

- `hum_dependency_up{dependency="worker"}` is 1 when all workers in the active HTTP pool are running. SQL routers also expose `dependency="sql"` for their usable connections. Hosts using shared sessions or jobs expose `dependency="redis"`. Redis can be down while the worker and SQL remain up. An unconfigured dependency has no series. A scrape reads the last observed state; it does not run a probe.
- `hum_recovery_attempts_total` counts worker-pool replacement and Redis reconnection attempts after successful startup. `hum_recovery_failures_total` counts failed attempts, not denied requests; `hum_recoveries_total` counts successful attempts. None of these counters means a write was replayed.
- To distinguish the two recovery paths, read `hum_dependency_recovery_attempts_total`, `hum_dependency_recovery_failures_total` and `hum_dependency_recoveries_total`. `dependency="pool"` means replacing the whole worker pool, including its SQL connections; it does not diagnose which component failed. `dependency="redis"` means reconnecting only the shared Redis client and is absent if Redis is not configured. Each unlabelled counter above is the sum of its per-dependency counters for this host.
- `hum_last_healthy_timestamp_seconds` is the Unix time of the most recent successful startup, readiness response or recovery that left the app available. A liveness check or metrics scrape does not advance it.
- With export enabled, `hum_otlp_spans_pending` counts spans queued or in flight. `hum_otlp_spans_exported_total` counts collector-accepted spans; `hum_otlp_spans_dropped_total` counts local drops and unacknowledged or rejected spans. `hum_otlp_export_failures_total` counts failed or partially rejected POSTs. Alert on increasing drops, not just failed POSTs: overload can drop a span without sending it.

For example, `histogram_quantile(0.95, sum by (le) (rate(hum_http_stage_duration_seconds_bucket{stage="queue"}[5m])))` estimates p95 queue wait across hosts. Compare it with the admission ratio before increasing worker counts.

To locate a replica losing queued callers, scrape each replica directly as a separate private target. With standard Prometheus `job` and `instance` target labels, the following query attaches the configured replica ID at query time, without adding it to every request series:

```promql
rate(hum_http_stage_duration_seconds_count{stage="queue_abandoned"}[5m])
  * on (job, instance) group_left(instance_id) hum_instance_info
```

The join omits targets without a configured ID. For a rising rate on one replica, compare its admission and dependency gauges, then filter spans by its `service.instance.id` and `hum.outcome=disconnected`. To locate failing recovery attempts, use `increase(hum_dependency_recovery_failures_total[5m])` on the left side of the same join; `dependency` distinguishes pool replacement from Redis reconnection. A shared scrape URL behind a load balancer cannot distinguish individual replicas reliably.

The counters reset when the host restarts. They have no user, path, SQL or request-ID labels. Look at the response status distribution first. For `429` check the quota and `Retry-After`. For `503` check readiness and worker capacity before increasing limits. A missing response does not tell you whether a write committed; read current state before retrying.

## Drain one replica during a rolling deployment {#rolling-drain}

First confirm that **both builds can open the same storage**. A SQL host checks the full migration history on startup and recovery. Even an additive migration can prevent an older build from reopening the database. If the histories differ, do not start the replacement against the live database as a compatibility test: startup can apply pending steps. Inspect the [migration plan](sql.html#migrations) first. For example, [Triage's discussion upgrade](triage.html#persistence) requires a coordinated stop.

For compatible replicas, start the replacement first. Check `GET /readyz` **from its own loopback interface** and add it to the routing pool only after it returns `200`. Arrange for a local readiness monitor to remove an unready replica from the balancer; do not expose loopback probes or use `/healthz` to pick backends. Setting a grace period does not itself change any balancer's routing table.

On hosts being rolled, set `HUM_PRE_DRAIN_MS` in the **Node host service environment before startup**. It accepts integer milliseconds from `0` to `60000`; the default `0` closes the listener immediately as before. For example, to try a five-second grace locally, start `HUM_PRE_DRAIN_MS=5000 ./hum serve examples/gateway`. An embedded host takes `createServer({command, args, preDrainMs: 5000})`.

1. Send `SIGTERM` to the old host (or call `server.drain()` when embedded). Loopback `GET /readyz` immediately returns `503`, even for a probe already waiting on SQL or Redis. The dependency check can finish without holding the response open. `GET /healthz` stays `200` while the listener is open. The host stops scheduling new jobs and recovery attempts. Healthy application traffic, including writes still routed to this host, continues to use its usual authentication, admission limits and workers throughout the grace period.
2. At the end of grace, the old listener stops accepting connections. Open event streams and WebSockets close; ordinary admitted requests and already-running jobs can finish within the normal shutdown deadline. Another stop signal does not extend either phase. There is no grace to wait out when startup fails before the host is ready.
3. Allow **both** intervals before an orchestrator force-kills the process. Pick grace to cover the readiness check interval, failure threshold and routing propagation time. The shutdown timeout (15 seconds by default; embedded option `shutdownTimeoutMs`) starts **after** grace and bounds outstanding work, not routing convergence. For a measured five-second convergence and a 15-second drain, a 30-second external termination budget leaves headroom for cleanup. A pre-stop sleep before `SIGTERM` does not withdraw Hum's readiness.

Use shared durable state for writes across hosts and [shared sessions](redis.html#sessions) if clients must switch replicas without signing in again. A drain neither transfers live document workers nor replays traffic. If a write's response is lost, inspect durable state before retrying. This sequence requires overlapping healthy replicas; replacing a lone Compose app does not create that overlap.

## Recover from a dependency outage {#recovery}

For automatic recovery of a file-backed snapshot, use Node 22.15+, 23.10+ or 24+. Earlier supported Node releases can start the snapshot app, but cannot safely reopen SQLite in read/write mode without creating a missing file. Restart those hosts manually after restoring the original files. SQL routers and local password accounts still require Node 24.16+ LTS or 26.1+.

Use `GET /healthz` from loopback for **liveness** and `GET /readyz` for **readiness**. A live host can return `200` for liveness and `503` for readiness: do not restart it just because a dependency is down. Readiness checks the current worker pool. It issues a read-only `SELECT 1` and rollback on idle SQL connections, and a `PING` on the actual shared session or job connection when Redis is configured. Checks start at most once per second per pool; concurrent callers share an in-flight check. They do not dispatch handlers, interrupt transactions, wait behind busy workers, or contact Redis on an unconfigured host. A stalled SQL exchange has the configured frame timeout; Redis has a three-second deadline. HTTP saturation, an unavailable collector and a failed application validation are not dependency outages.

If only Redis fails, Hum stops admitting application exchanges and distributed ticks but keeps its workers and database open. It reconnects to the configured Redis endpoint and database. Both Redis reconnects and worker-pool replacements use randomized backoff so replicas do not all retry on the same clock: the first wait is 250–500 ms; the window doubles after each failed attempt, up to a 5–10 second wait. These waits are in addition to the attempt itself. A successful Redis handshake and `PING` restore access without restarting even a `:memory:` app. Session cookies still need a current record; see [Redis recovery](redis.html#recovery). This does not recover a lost worker or an erased database.

After a **successful first probe**, a SQL router using PostgreSQL or a SQLite file, or a snapshot router using a file, can replace its pool. Hum retires the failed pool, closes its streams and connections, and waits for outstanding work to settle. New application exchanges get `503` during the outage. Each re-probe tries a fresh worker greeting and compatible protocol, the configured resources and the database startup checks; only a complete pool returns to service. Keep the same database, configuration and worker binary. Recovery requires the original local application and account database files, even when only the accounts use SQLite. It does not initialize missing files. Account-backed local sessions can require sign-in after recovery; Redis-backed sessions depend on their records still existing.

Restore the failing dependency first. Watch the two probes, the dependency gauges and the recovery counters. Persistent readiness failure warrants checking connectivity, certificate trust, locks and migration history, **not** clearing the database. If authentication needs the unavailable service, the protected metrics endpoint may be unavailable too; Hum does not bypass it for a scrape. In an embedded host, HTTP-only settings keep readiness closed until `server.probe()` succeeds. If startup never succeeded, fix the configuration and start the host again. A volatile router or `:memory:` database stays unavailable after pool loss rather than silently starting from empty state. An already-dispatched write may have committed without a reply: **inspect the stored result before retrying**. Recovery never re-runs that request or transfers already-queued writes to a new worker.

## Rehearse load and recovery {#drill}

To check a native listener without a database, run the [socket churn drill](benchmark.html#native-pairs). Every five minutes the clients disconnect and the process stays up. Each checkpoint reconciles acknowledged writes and rejected requests, checks for open connections and compares descriptor and thread counts with the warm process. Inspect RSS separately in [native-soak.jsonl](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/native-soak.jsonl). The last check requires `stopped` after `SIGTERM`.

Run the hosted SQLite drill below from a framework checkout on an x86-64-v3 Linux Docker runner. It starts its own release host, compiled Rattle worker and file-backed SQLite database. No port is published, there is no external network, and the anonymous data volume is removed with the container. It does not take a deployment URL or use an existing database.

```sh
./hum build bench/reliability/app
./hum release examples/server hum-server:local
bash bench/reliability/run.sh smoke         # two seconds of traffic, then both faults
bash bench/reliability/run.sh 900 8         # fifteen minutes, eight clients
```

The benchmark workflow runs the 900-second, eight-client drill independently of the PostgreSQL comparison and archives `recovery.jsonl`. The duration is 1–86400 seconds; the client count is 1–32 (default 4). Set `HUM_SERVER_IMAGE` to use a different local Hum release runtime. Each client repeatedly increments its own SQL counter over HTTP and reads the exact expected value. Each request has a 10-second timeout. The driver retains counters and latency buckets, not a list of responses. JSON lines report throughput, a p95 latency bucket upper bound, maximum latency, sampled process count, combined server/worker RSS and open descriptor counts. The container has a two-CPU quota and a 512 MiB memory limit including the driver. The drill app reserves 32 MiB for Rattle’s generic type tables; application builds keep the compiler default. A load sample above 384 MiB combined server RSS or 256 combined descriptors fails the run. RSS can count shared pages more than once; these budgets are for this fixture, not production sizing recommendations.

After the load, the drill waits for a real increment to execute **inside an uncommitted transaction** before killing the Rattle worker. It repeats the interruption with the SQLite subprocess, temporarily taking the database directory and its journal offline. While storage is missing, the host must stay live, refuse writes, remain unready through a recovery attempt and not create replacement data. The drill restores the original directory, checks the recovery counters, and issues a fresh write. A zero exit and final `type: pass` require SQLite's integrity check, exactly two fault-handler dispatches and an exact match between acknowledged counts and the database after host shutdown. This tests process loss and missing storage, not power loss, backup restoration or PostgreSQL failover.

## Rehearse a PostgreSQL crash and host drain {#postgres-drill}

Use the same Linux runner and checked app as above. Run `npm ci` from the checkout **before** building the release image so it includes the pinned PostgreSQL adapter. The drill does not install packages. Docker fetches the pinned PostgreSQL 17 image if missing. The two containers share only a private loopback network; no ports are published. They use a fresh database and anonymous volumes removed on exit, including on a failed assertion.

```sh
npm ci
./hum build bench/reliability/app
./hum release examples/server hum-server:local
bash bench/reliability/postgres.sh smoke       # one second of load on each side of the crash
bash bench/reliability/postgres.sh 900 8       # fifteen minutes, eight clients
```

Two hosts serve the same database under distinct PostgreSQL logins. With `900 8`, four clients write to each host for 450 seconds before the crash and 450 seconds after recovery. Even `1` client uses two lanes to exercise both hosts. Each client reads its numbered receipts through the opposite host. PostgreSQL records the writer's login. Disk usage grows with the number of receipts; clients retain only their last acknowledged sequence.

At the midpoint, the old worker inserts a distinct receipt **before commit**. The other host commits another write while that transaction is open. The driver kills PostgreSQL with `SIGKILL`. Both hosts must stay live, withdraw readiness, reject writes and retry recovery. After restart on the original volume, each host must recover and commit a new write. The interrupted receipt must be absent and its handler must have run exactly once.

For changeover, the driver suspends another insert before commit and sends `SIGTERM` to the old host. The replacement must commit three writes: during the three-second readiness withdrawal, after the listener closes but before the old transaction commits, and after the old host exits. The drained request must receive `204`, the replacement must read it back and both hosts must exit cleanly.

Look for JSON `audit` records after the database restart and after both hosts exit. An independent SQL connection checks the unique receipt IDs and writer login against each client's acknowledged sequence, detecting gaps, extras or an unexpected client or host. A zero exit and a final `type: pass` require both audits, not just matching row totals or a green readiness probe. This is a single-node PostgreSQL crash/restart with ordinary durable settings and a driver-directed handoff between two processes. It does not test a proxy rollout, replicated failover, power loss, recovery from backup or the fate of arbitrary writes whose replies are lost.

The benchmark workflow runs both drills independently. Download `postgres-recovery-drill` for `postgres-recovery.jsonl` and `recovery-drill` for the SQLite results. The [published results](benchmark.html#service-results) distinguish load requests from the extra writes used to test recovery and drain. For PostgreSQL, compare `verifiedReceipts` in the final `pass` with `acknowledgedWrites` in that same record, not the smaller count in `load`.

## Rehearse a native PostgreSQL failover {#native-failover}

Use this drill to check whether **every acknowledged write survives promotion to a different database server**. It starts two [native Hum listeners](native.html#postgres) and a disposable PostgreSQL 17 primary and physical standby, each with its own data volume. Nothing is published. All four containers have networking disabled; the apps use loopback HTTP and the database connections, including the replication stream, use private Unix sockets. The drill accepts no database URL or volume name and removes its own containers and anonymous volumes on exit.

Run from a full checkout on x86-64-v3 Linux with Bash, GNU `timeout`, and a local Linux/amd64 Docker Engine. The first run needs access to the pinned PostgreSQL and curl images. Neither the listeners nor the load driver use Node, npm or a Hum release image.

```sh
./hum build bench/reliability/app
bash bench/reliability/failover.sh smoke    # two-second load window on each primary

# Fifteen minutes of load: 450 seconds before promotion and 450 seconds after.
set -o pipefail
bash bench/reliability/failover.sh 450 | tee native-failover.jsonl
```

The numeric argument is **seconds per stage**, from 1 to 3600. Two clients issue concurrent load, one to each replica. Each client numbers its writes from one within its own slot; only HTTP `204` advances that sequence. A missing reply or unexpected status fails the run without replaying the write. The driver keeps four counts; database space grows with the number of acknowledgements.

1. **Replicate.** The drill takes a physical base backup of the primary, starts the copy in recovery, and waits for the named standby to report `streaming` and `sync` on the primary. `synchronous_commit=remote_apply` makes pre-cutover commits wait for replay. Both listeners must accept writes before the fence.
2. **Fence, then promote.** After the first load window finishes, the drill sends `SIGKILL` to the primary and checks that it has exited with restart disabled. One fresh write through each old listener must return `503`. An independent `psql` connection audits the pre-fence receipts **on the standby while it is still in recovery**. Only then does the drill remove both old listeners and explicitly promote that standby.
3. **Repoint and audit.** The drill starts two native listeners against the promoted server's socket and confirms both can read and commit new writes. It removes the listeners, confirms the old primary is still stopped, and audits all four slots on the new primary. For each slot, the row count and distinct sequence count must equal the HTTP acknowledgement count, with sequence numbers from one through that count and the expected database login. An extra slot, duplicate, gap, or persisted outage probe fails the audit even if total row counts match.

**Pass condition:** require a zero exit status, two positive replica counts in each `load` record, and `audit` records for `fenced-standby` and `promoted-primary` with `invalidSlots: 0`. The last line must be `type: pass`, with equal `acknowledgedWrites` and `verifiedReceipts` covering both windows. If piping to `tee`, keep `pipefail` on so an aborted drill cannot appear successful.

In the [alpha.32 results](benchmark.html#alpha-32), the standby held all 224,208 receipts before promotion. The promoted server held all 461,279 at the final audit. Download [native-failover.jsonl](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/native-failover.jsonl) to compare each listener's count with both audits.

This is a **controlled cutover**, not automatic HA. It pauses the load between windows, kills a known primary without restarting it, and changes the apps' socket mounts explicitly. The promoted database has no remaining synchronous standby. The drill does not test automatic election, network partitions, fencing a live machine, uninterrupted service, or arbitrary writes whose replies were lost. In production, establish that the old primary cannot accept writes before promotion, restore redundancy, and reconcile uncertain operations rather than retrying blindly.

## Roll back the app image only {#rollback}

For an experimental [private Compose deployment](deployment.html#deploy), keep the full **local image IDs** printed by the rollout preview and retain both images. Use the same Docker daemon, project name, checkout, exported settings, secret files and authentication overlay. Do not use a tag, shortened ID or registry manifest digest. Stop competing deploys, secret rotations and manual Compose changes during preflight and apply.

For a [reviewed expansion](postgres.html#compatible-rollout), first deploy the older image **with** its approval using `./hum deploy … --apply`, then deploy the new image **without** it. To roll back, export `HUM_MIGRATIONS_COMPAT="$HUM_SECRETS_DIR/migrations.json"` again before both commands below. The launcher checks the older image's original approval, including file contents, owner and mode, separately from the current shared settings. Omitting it, replacing it or adding an approval to a previously strict image fails preflight. Unset it to return to the strict new image. An unmanaged approval cannot be recovered from the mounted file alone.

With `PREVIOUS` and `CURRENT` set to the reviewed `sha256:…` IDs from the rollout, for a deployment using access keys:

```sh
./hum deploy "$PREVIOUS" --rollback-from "$CURRENT" --keys
# Confirm the previous binary can use the current schema and data, or restore
# and verify a compatible backup under a separate maintenance procedure.
./hum deploy "$PREVIOUS" --rollback-from "$CURRENT" --keys --apply
```

Use `--identity` or no overlay instead if that is how the installation runs. Preview is read-only. It refuses a source other than the installed app, a target other than the previous distinct image recorded on that container, a missing image, a changed deployment configuration or a change in secret contents, ownership or file mode. A container created outside the managed rollout may have no record: do not guess a predecessor. Keep your normal release inventory and verified backups separately. If settings or secrets actually changed, plan a reviewed deployment; do not restore revoked credentials just to pass preflight.

Apply recreates **only the app**, pinned to that exact ID, and checks its readiness and image. It does not pull or restart the proxy, restore secret files, remove a volume, or reverse a migration. Application startup still runs normal database checks; incompatibility can leave the app unavailable. Local sessions can be lost. Verify that the private proxy is running, that anonymous access is challenged, that the normal factors are required, and that a known committed record is still present. No automated database recovery or zero-downtime guarantee is implied.
