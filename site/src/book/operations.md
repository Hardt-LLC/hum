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

## Read the timing {#timing}

`HUM_LOG=1` emits one JSON object per line on host stdout. Release mode already does this. Reserve worker stdout for the Hum protocol. Find the `request` event whose `requestId` matches the header.

`route`
: A matched pattern such as `/trace/:value`, never the value of a capture. A request without a matched pattern uses a short label such as `http`. Keep secrets out of registered literals.
`status` and `ms`
: HTTP status and elapsed milliseconds through response close. A disconnect before completion is recorded as `499`. An accepted WebSocket handshake is `101`; it is not timed for the lifetime of the socket. An SSE request remains open while subscribed.
`queueMs` and `workerMs`
: Time waiting for a worker, then time inside the exchange, including any snapshot refresh or database work. The same values are available as `queue` and `worker` in `Server-Timing`. Requests handled entirely by the host have no worker timings.
`statements` and `sessions`
: SQL calls made in the exchange and live document sessions at close. Sessions are not a count of signed-in accounts.
`sqlMs` and `finishMs`
: Time waiting for SQL calls, including transaction start on the first call, then time waiting for commit or rollback. Both include communication with the SQLite child process or the host’s asynchronous PostgreSQL connection and are **inside** `workerMs`. Logs include time spent waiting on a failed exchange, but only for phases that started. The host does not send these breakdowns as HTTP headers. A request that never calls the database has `statements: 0` and no SQL timings.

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

- `hum_http_requests_total` counts finished requests by method and status.
- `hum_http_requests_in_flight` counts requests still open, including event streams.
- `hum_http_request_duration_seconds` is a cumulative histogram with bucket, sum and count series. The unit is seconds, not the milliseconds used in logs.

The counters reset when the host restarts. They have no user, path, SQL or request-ID labels. Look at the response status distribution first. For `429` check the quota and `Retry-After`. For `503` check readiness and worker capacity before increasing limits. A missing response does not tell you whether a write committed; read current state before retrying.
