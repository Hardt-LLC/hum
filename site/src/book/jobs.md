# Background jobs and schedules

Enqueue work in the same SQL transaction as the change that requires it. By default one writer serves requests and runs jobs; no HTTP endpoint, second worker or public scheduler credential is needed. To reserve and execute jobs on different hosts, use [PostgreSQL and Redis](redis.html#queue). The reports example shows how a delayed job, its retries and its SQL output survive a restart.

## Generate a report {#reports}

Start the example in a checkout with a persistent database:

```
HUM_DATABASE=.hum/data/reports.sqlite ./hum dev examples/jobs
```

In another terminal, submit a report and inspect its status and output. `POST /reports` returns `202` when the request commits. The report itself appears only after a later tick commits the handler's work.

```
base=http://127.0.0.1:4317
curl -i "$base/reports" -H 'Content-Type: application/json' -d '{"id":"sales-today","source":"sales"}'
curl "$base/jobs/sales-today"
curl "$base/reports"
```

Add `"at":1893456000` to a new submission to defer it until 2030-01-01 00:00 UTC. Times are **absolute Unix seconds**, not milliseconds or relative delays; `0` means already due. Stopping the app pauses execution, not the clock. Restart with the same database to resume.

Try `"source":"missing"` with a new ID: the service enqueues, cannot find the source, and returns `422`. Looking up that ID gives `404` because the request rolled back. A duplicate committed ID returns `409` without replacing its original job. These routes are a local demonstration: for deployment authorize submission, status, publication and cancellation in the ordinary route guards and limit who can add work.

## Run reports without Node {#native}

Create a native project with `hum new --native --jobs reports` or unpack the [reports starter](../hum-native-jobs.tar.gz). From its directory:

```sh
export HUM_NATIVE_SQLITE="$(mktemp -d)"
./hum build
./hum migrate
./hum serve
```

Use the [same report requests](#reports) above. You can instead select [native PostgreSQL](native.html#postgres). The app calls `Native::serve_sql_jobs` with its SQL routes, database identity, migrations including `JOB_MIGRATIONS`, and the handler. Offline migration and inspection commands do not run jobs.

A timer inside the listener checks for one due attempt, then waits 250 ms before checking again. A successful reservation commits before the handler runs. SQLite serializes each transaction with HTTP. PostgreSQL keeps one writer permit through the two transactions, without adding a database connection. A missed reservation does not authorize execution. Job SQL effects commit with the completion marker; network requests and other external side effects still need their own idempotency keys. Use the hosted queue for Redis dispatch across hosts.

## Register the queue {#register}

Use `Router<Database>` and register reads with `read`, as for [SQL handlers](sql.html#transactions). Include `JOB_MIGRATIONS` once as a contiguous group in your migration array. For an existing app, place that group **after all previously applied steps**. Keep its position when you add later application migrations; the entire ordered history is checked on restart. The tables `hum_jobs` and `hum_schedules` and their due-time indexes belong to the queue.

```rt At the end of main
let mut steps = REPORTS.to_vec();
steps.extend_from_slice(JOB_MIGRATIONS);
app.run_sql_jobs(&steps, generate)
```

The handler signature is `fn(&mut Database, &Job) -> Result<(), Response>`. `Job` contains `id` and `kind` strings, a decoded `Json` payload and the one-based `attempt`. Match on the server-defined kind; return `Ok(())` only after the intended SQL effect is complete. Propagate SQL failures with `?` and return `Err(Response::error(...))` for a rejected attempt. Do not turn an error into `Ok(())` merely to create a success response. Jobs do not run HTTP middleware or inherit a user's session: authorize the original request and store the identifiers needed to recheck application policy when the job runs.

## Enqueue and inspect {#enqueue}

Inside a SQL write handler, `db.enqueue(id, kind, &payload, at, max_attempts)?` returns `true` for a new row. `false` means the ID already exists, including a terminal job: no payload, clock or attempt limit was changed. Make IDs stable across client retries and scope them to the right user or tenant. IDs and kinds accept 1–64 ASCII letters, digits, hyphens and underscores. Compact JSON payloads may occupy up to 4,096 UTF-8 bytes and must satisfy the ordinary JSON nesting limit. Store a reference rather than a large document. The attempt limit is 1–10 inclusive; all time values are `u32` seconds.

`db.job_status(id)?` returns `None` or a JSON object with `id`, `kind`, `state`, `attempt`, `max_attempts` and `eligible_at`. `queued` has not yet been claimed; its eligibility time is its requested start time. `running` means a durable attempt has been reserved, **not** that code is currently executing; its eligibility time is the earliest retry or exhaustion check. `done` and `failed` are terminal and have null eligibility. The queue keeps terminal rows for inspection and deduplication. Plan retention explicitly: deleting a terminal row also releases its deduplication key. Investigate a failed job before submitting new work with a new ID.

## Schedule a recurring job {#schedule}

`db.schedule(id, kind, &payload, first_at, every_seconds, max_attempts)?` registers a fixed-rate schedule; the interval must be positive. Like enqueue, it returns `false` for an existing ID without resetting it. The example accepts the same report input with an additional `every` value, in seconds:

```
curl -i "$base/schedules" -H 'Content-Type: application/json' -d '{"id":"minute-report","source":"sales","every":60}'
curl "$base/reports"
curl -i -X DELETE "$base/schedules/minute-report"
```

Slots stay anchored to `first_at`. For example, with first slot 10 and interval 7, a tick at 32 materializes only `minute-report:31`; the next slot is 38. Missed slots coalesce rather than generating a burst after downtime. Advancing the schedule and inserting its occurrence commit together. An occurrence ID is `schedule-id:slot-seconds`, outside the caller-supplied job ID namespace. Each occurrence has its own retry budget. `db.cancel_schedule(id)?` reports whether it removed a schedule; it does not revoke a job already materialized. Reusing a schedule ID does not replace an occurrence at an existing slot. If the next slot would exceed the `u32` time range, no further occurrences are materialized.

## Understand retries and atomicity {#recovery}

The host sends one private tick per second, with at most one outstanding. A selection tick materializes at most one due schedule, then selects at most one eligible job, earliest eligibility first with ID as the tie-breaker. It commits the new attempt number and recovery time **before invoking application code**. A later tick executes that claim in a separate transaction. The queue therefore runs at most one handler per tick, normally one job per two ticks even without competing traffic. Times are eligibility bounds, not deadlines. Keep work short because the same writer serves HTTP and the usual per-dispatch SQL limits and worker deadline apply.

On success, all handler SQL and the transition to `done` commit together. An error response or a failed SQL operation rolls back the entire attempt, including earlier successful statements. A lost process or transaction acknowledgment cannot leave a committed report with a pending completion mark. A crash after reservation but before invocation **does consume** that attempt. Following a failure or restart, the next attempt can be claimed after 2, 4, 8, 16, 32 and then 64 seconds from the respective claim. After the last recovery deadline a selection tick marks the job `failed` rather than calling the handler again. If the process is down, no attempts run until service resumes.

To see a retry, submit a report from the existing but unpublished `forecast` source. Its handler inserts a report, detects the unavailable source and returns an error: no report is visible. Publish the source with `curl -i -X POST "$base/sources/forecast/publish"` before the retry budget expires; a subsequent successful attempt creates a single report. Leave it unpublished to see terminal failure instead.

**The atomicity guarantee covers only SQL on the same database handle.** A handler may be invoked more than once, or may exhaust its budget after interrupted claims. A network call, payment, message or file write cannot be undone by SQL rollback. For external delivery, write an outbox row in the successful SQL transaction and use a separate sender with a stable, recipient-enforced idempotency key. Neither local nor distributed dispatch promises exactly-once external effects.
