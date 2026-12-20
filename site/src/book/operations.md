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

With request logging enabled, the host also returns `traceparent: 00-<traceId>-<spanId>-01`. Search the JSON log by `requestId` for this exchange, or by `traceId` across a trusted service chain. By default each request starts a new trace: `traceId` is the request ID and `spanId` is a fresh 16-digit hexadecimal ID. Inbound trace headers have no effect. Without logging there is no span header; `X-Request-ID` still works. No collector is required.

**Continuing a proxy trace is opt-in.** Only enable `HUM_TRUST_TRACEPARENT=1` in the **host service environment** behind a trusted tracing proxy. The proxy must discard public trace headers and write its own `traceparent` before authenticating to Hum. Do not enable this on the stock Caddy example, which forwards client headers. For an embedded host, use `createServer({command, args, proxy, log, trustTraceparent: true})`. Both proxy authentication and request logging are required.

After proxy authentication Hum accepts one lowercase W3C version `00` header with nonzero trace and parent IDs. A valid parent supplies `traceId` and `parentSpanId` in the log, **never** `requestId` or the new `spanId`. Missing, duplicate, malformed and unsupported headers start independent traces without rejecting the application request. Client sampling flags cannot turn logging on or off; the response's `01` flag reflects local recording. Hum does not record or propagate `tracestate` or `baggage`.

## Read the timing {#timing}

`HUM_LOG=1` emits one JSON object per line on host stdout. Release mode already does this. Reserve worker stdout for the Hum protocol. Find the `request` event whose `requestId` matches the header.

`route`
: A matched pattern such as `/trace/:value`, never the value of a capture. A request without a matched pattern uses a short label such as `http`. Keep secrets out of registered literals.
`status`, `outcome` and `ms`
: HTTP status, result category (`success`, `redirect`, `client_error`, `server_error`, or `disconnected`), and elapsed milliseconds through response close. A disconnect before completion is recorded as `499`, including a forced shutdown of an event stream. An accepted WebSocket handshake is a `101` success; it is not timed for the lifetime of the socket. An SSE request remains open while subscribed.
`queueMs` and `workerMs`
: Time waiting for a worker, then time inside the exchange, including any snapshot refresh or database work. The session recheck between those stages is part of `ms`, not either stage. A session rejected at that point can have `queueMs` but no `workerMs`. Completed exchanges also report `queue` and `worker` in `Server-Timing`.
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
- `hum_http_request_duration_seconds` is the cumulative request histogram. `hum_http_stage_duration_seconds` has the same buckets, with a fixed `stage` label: `queue`, `worker`, `sql`, `commit`, or `rollback`. Each stage contributes at most once per HTTP request and only when its timing is available at close. SQL is total statement time, not a per-query latency. Do not add nested stages to `worker`. Histograms have bucket, sum and count series; the unit is seconds, not the milliseconds used in logs.

For example, `histogram_quantile(0.95, sum by (le) (rate(hum_http_stage_duration_seconds_bucket{stage="queue"}[5m])))` estimates p95 queue wait across hosts. Compare it with the admission ratio before increasing worker counts.

The counters reset when the host restarts. They have no user, path, SQL or request-ID labels. Look at the response status distribution first. For `429` check the quota and `Retry-After`. For `503` check readiness and worker capacity before increasing limits. A missing response does not tell you whether a write committed; read current state before retrying.
