# Redis across replicas

A browser can sign in on one Hum host and sign out on another. A job reserved on one host can run on a different one. Redis shares the temporary state; PostgreSQL holds the durable jobs and application data. Both features are opt-in.

## Configure one deployment {#configure}

In a generated project run `./hum add redis`. Add `postgres` for distributed jobs and `identity` for OIDC. In the framework checkout run `npm ci --ignore-scripts`. Nothing connects to Redis unless you configure it. For a local Redis server on the same machine, an access-key app can use:

```
export HUM_REDIS=redis://127.0.0.1:6379/0
export HUM_REDIS_NAMESPACE=reports_dev
HUM_KEYS=/private/reports.keys ./hum serve
```

Set both variables on every replica. The namespace is 1–64 ASCII letters, digits, underscores or hyphens. Pick a distinct name for every app, environment and database. Keep it stable during an ordinary restart. Use a new namespace when restoring a backup or invalidating all browser sessions. Do not roll back to a namespace that can still hold valid credentials.

Use a trusted, private standalone Redis 7 server with a dedicated account, enough memory and a no-eviction policy. For a remote server use `rediss://` with a trusted certificate and hostname. Plain `redis://` is restricted to loopback. Pass credentials as a secret, not in command history. Hum accepts an optional numeric database path, not arbitrary client options or query parameters. The service uses Redis scripts, expiring keys, sorted sets and lists. The default Compose network is internal; add services to that private network or provide explicit restricted connectivity. Do not publish Redis to the Internet.

All session and queue keys start with `hum:` followed by the namespace and a colon. For example, limit the Redis account for `reports_dev` to the key pattern `~hum:reports_dev:*`. The client needs `PING` and `INFO` for startup and `SELECT` for a nonzero database. Allow `EVAL` and the commands used by the scripts: `TIME`, `GET`, `GETDEL`, `SET`, `DEL`, `EXISTS`, `EXPIRE`, `ZADD`, `ZCARD`, `ZREM`, `ZREMRANGEBYSCORE`, `LLEN`, `LPOP` and `RPUSH`.

## Share sign-in and revocation {#sessions}

With [access keys](state.html#sessions) or [OIDC](identity.html), replicas must use the same public origin, credential file contents, session lifetime, quotas and namespace. Keep the clock synchronized on all hosts. A new key file or account mapping selects a new set of session records. Drain old hosts when changing access policy: until then, they can still honor the previous policy.

Rotation, account limits and global capacity are checked together in Redis. Sessions expire without renewal. Logging out removes the ID across hosts; a queued request and a channel delivery check access again before proceeding. A request already running is not canceled. OIDC state, nonce and PKCE verifier stay server-side, but now the callback can arrive on any replica. The binding can be consumed only once. Protect Redis like the identity service itself, including any backups.

This does not share a live document's Rattle process, rate-limit counters, uploaded files or WebSocket subscribers. Use sticky routing for live documents. Session sharing does not replicate a local SQLite file or an in-memory application. Use one PostgreSQL database for shared mutable service state.

## Hand off background work {#queue}

When upgrading a local queue, stop every old scheduler and rebuild the job binary and host together before enabling Redis. An older binary can still run local ticks with the new host, but startup rejects it for distributed dispatch before touching the queue.

Generate `hum new --jobs reports`, change into `reports`, run `./hum add postgres redis` and `./hum build`. Supply `HUM_DATABASE` for a dedicated [PostgreSQL database](postgres.html#configure) and the Redis settings above. Run these in separate terminals with the same environment:

```
HUM_JOB_ROLE=producer ./hum serve app 4317
HUM_JOB_ROLE=consumer ./hum serve app 4318
```

Submit a [report](jobs.html#reports) to port 4317 and read `/reports` on port 4318. Both processes can serve ordinary HTTP. The roles only control background work. The default, `both`, lets any replica select or perform an attempt. A producer reserves due work and advances schedules. A consumer takes a ticket from Redis and looks up its payload in PostgreSQL. Without a consumer, an outstanding ticket blocks new reservations rather than filling Redis indefinitely.

A ticket contains only the job ID and attempt number. The producer publishes it after PostgreSQL commits the reservation. A consumer takes it only when its writer is free, then locks the matching running attempt before calling the handler. A stale ticket cannot complete a newer attempt. The handler's SQL and the completion mark commit together.

A Redis lease allows one selection or execution at a time per namespace. Graceful shutdown waits for this work within the normal drain deadline. If a host crashes, another dispatcher must wait for the lease to expire (three frame timeouts plus six seconds, 96 seconds by default). PostgreSQL still decides whether the attempt is eligible. This design favors recovery and bounded backlogs over parallel job throughput.

## Recover after interruption {#recovery}

A failed connection or Redis command withdraws the host from service. Restore Redis and check `/readyz` on the loopback interface. [Established durable routers](operations.html#recovery) re-probe automatically; restart explicitly after a failed initial probe or loss of volatile state. Hum does not switch to process-local authentication, replay an unfinished command or migrate local sessions. Losing Redis records can require a new login.

A crash between SQL commit and publication, or after a consumer pops a ticket, consumes the reserved attempt. A producer can recover it once both the lease and the [SQL retry deadline](jobs.html#recovery) have expired. A failed handler may run again. External work still needs an idempotency key. Do not mix local and distributed schedulers on the same database.

For integration tests, set `HUM_TEST_REDIS` to a disposable loopback Redis URL and `HUM_TEST_JOBS` to a separate, empty PostgreSQL database. Run `./hum test`. Tests use random Redis namespaces. Do not use a live deployment for testing.
