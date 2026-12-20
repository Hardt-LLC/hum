# PostgreSQL

A SQL router can use a dedicated PostgreSQL database instead of a SQLite file. Its handlers keep the same Database API, parameter bindings and request transaction. Choose the database at deployment; Hum does not translate schemas or copy data between engines.

## Connect an application {#configure}

This chapter covers the Node host. For a private local socket without Node, use [native PostgreSQL](native.html#postgres).

In a standalone project, run `./hum add postgres`. In a framework checkout, run `npm ci --ignore-scripts`. SQLite-only applications do not need the `pg` driver. Use a supported PostgreSQL server and a dedicated database owned by an application role, not a superuser or an account shared with other apps. For example, as an administrator in `psql`:

```sql
CREATE ROLE hum_app LOGIN;
\password hum_app
CREATE DATABASE hum_app OWNER hum_app;
\connect hum_app
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO hum_app;
```

Set `HUM_DATABASE` to a `postgres://` or `postgresql://` URL with a host and database name. For example, the shape for a local server is `postgresql://hum_app@127.0.0.1:5432/hum_app`. Supply a password in the URL when the server requires one; percent-encode reserved characters in credentials. Inject the complete URL as a secret. Do not paste passwords into a command line, commit them or print them in startup logs. With the environment set, start your SQL application as usual.

Off loopback the connection requires TLS with certificate and hostname verification. `sslmode=verify-full` and `sslmode=require` both require verification; there is no fallback to plaintext. Loopback (`localhost`, an IPv4 loopback literal or `::1`) allows plaintext by default; specify `sslmode=verify-full` to require verified TLS there too. Hum accepts no other URL settings except `sslmode=disable` on loopback. Use the server's certificate hostname and a trusted issuing CA. Do not disable certificate checks to resolve a trust error.

## Size the connection pool {#pool}

By default a single Rattle worker and PostgreSQL connection handle every request. To let reads proceed while a write is running, build a [Dispatch project](dispatch-app.html#start), set `HUM_DATABASE` and run:

```
HUM_READERS=2 ./hum serve
```

This opens three long-lived database sessions. The writer handles mutations and background work. Each extra worker owns a connection to the same database, not a lagging replica. Hum sends GET, HEAD and OPTIONS to the least busy reader. Every statement in a request uses that worker's connection until commit or rollback. An overlapping read can see an older committed snapshot. A new request after a successful write sees that change or a later commit.

For independent writes, set `HUM_WRITERS` to the **total** number of writers (1–8, default 1). Set `HUM_READERS` to the number of extra read-only workers (0–8, default 0). For example, `HUM_WRITERS=4 HUM_READERS=2 ./hum serve` opens six connections. Each Rattle worker has a dedicated asynchronous connection in the host. There is no extra SQL process for PostgreSQL. Budget these **per host**, including during rolling upgrades. Connect directly or use a session-mode proxy.

Mutations go to a writer with the fewest outstanding requests. Without dedicated readers, reads use that same pool but still run in read-only transactions. The first writer alone schedules jobs. Shutdown waits for every lane, even when a client disconnects. A lost worker or connection withdraws readiness; restart the affected host. SQLite, snapshot and non-SQL routers reject multiple writers.

## Handle conflicting writes {#conflicts}

The default conflict body is JSON. A form handler can attach `response.on_conflict(|ui| { ui.text("Not saved. Reload before trying again."); })` to supply a `409` page instead. It is rendered before the commit decision, counts toward the response frame limit and must not rely on any changes having succeeded. See [the journal’s edit flow](fieldnotes.html#conflicts).

Two simultaneous requests can read the same draft. If they both try to publish it, a serializable transaction can fail during a statement **or at commit**. A confirmed PostgreSQL serialization failure (`40001`), deadlock (`40P01`) or lock timeout (`55P03`) returns `409` with a transaction conflict error. Hum rolls back the rejected change, suppresses its channel publication and keeps the connection available. No handler is replayed.

Read the latest state before deciding whether to resubmit. A network failure during commit is different: the outcome may be unknown. Do not assume that a missing reply, a `503`, or a lost connection means the write did not happen. Use stable operation IDs for external effects. Increasing the pool can help disjoint rows, but will not make a shared sequence row or a contested balance independent.

Each connection prepares up to 64 different statements, including any casts needed for integer parameters. Later statements still run without a saved name. Each read-only transaction also caches its first eight distinct successful queries, including bindings. A repeated, byte-identical call uses the cached result and still counts toward the 128-call limit. Commit and rollback discard these results. Write transactions never cache rows, so a second query can see the handler's own changes. This is not an HTTP response cache.

## Choose portable SQL {#dialect}

Hum sends PostgreSQL DDL to PostgreSQL, not through a SQLite compatibility layer. A portable pair of migration steps is:

```rt Inside run_sql's migrations
("notes", "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)"),
("welcome", "INSERT INTO notes(id,body) VALUES (1,'Welcome')"),
```

Supply explicit IDs with that schema: a PostgreSQL `INTEGER PRIMARY KEY` does not allocate the next ID. For a PostgreSQL-only application you can instead declare an identity column. SQLite `STRICT`, `AUTOINCREMENT` and `last_insert_rowid()` are not portable. PostgreSQL sequence numbers are not rolled back: gaps in generated IDs do not establish whether a request committed.

`db.query` accepts one `SELECT`. `db.execute` accepts one `INSERT`, `UPDATE` or `DELETE` and returns a count of affected rows. Bind text, safe integers and null with anonymous `?` slots; do not write `$1`, quote a slot, or build a statement from request data. PostgreSQL infers text and null parameter types from the expression. Use `CAST(? AS type)` where inference is ambiguous. Integer bindings preserve their integer type even in `SELECT ? AS n`. For a literal question mark, use `'?'`.

Use plain ASCII identifiers of at most 63 bytes, single-quoted literals with doubled apostrophes, distinct result column names and the default `public` schema. Scripts, comments, quoted identifiers, escape strings, dollar quoting, `::` casts, `WITH`, `RETURNING`, `SELECT INTO`, explicit row locks, catalog and migration-ledger references are not supported. Function calls are limited to `abs`, `avg`, `cast`, `ceil`, `ceiling`, `char_length`, `coalesce`, `concat`, `count`, `floor`, `greatest`, `least`, `length`, `lower`, `ltrim`, `max`, `min`, `nullif`, `octet_length`, `repeat`, `replace`, `round`, `rtrim`, `substring`, `sum`, `trim` and `upper`. A SQL router runs reviewed application SQL; these checks are not a sandbox for third-party SQL or database extensions.

Queries return named objects with null, `text`/`varchar`/`char`, safe `smallint`/`integer`/`bigint`, or finite `real`/`double precision` values. PostgreSQL `numeric` is **not** implicitly rounded; cast exact decimals to text if their full precision matters. Convert dates, UUIDs and other unsupported result types explicitly, even for a query that may return zero rows. Use `CASE WHEN flag THEN 1 ELSE 0 END` to return a boolean as an integer. Integers outside ±9,007,199,254,740,991, duplicate column names and non-finite floats fail the request.

## Apply migrations and handle failures {#transactions}

Start with an empty database and no other application schemas. Hum records migrations in `public.hum_migrations`; never edit it or give untrusted roles schema creation or table access. Concurrent router startups serialize migration checks on a transaction-scoped database lock. Every existing step must match its original position, ID and SQL, including whitespace. A new suffix and its history commit together or not at all. New migrations must work on each database engine you intend to deploy. Back up the database through PostgreSQL's backup tools before applying changes in production.

The first SQL call starts a repeatable-read, read-only transaction for reads or a serializable transaction for writes. Hum waits for the database to confirm the start before executing that statement. A request that does not issue SQL skips the transaction. A rejected statement poisons the whole request, even if the handler ignores it. An error response rolls back earlier writes. A constraint error or serialization conflict at commit is never reported as success. Hum does not automatically run the handler again: it might also have performed external work. Treat a dropped connection during commit as an unknown outcome; check an application idempotency key before retrying.

The same public limits apply to both drivers: 128 migration steps, 128 SQL calls per request, 8,192 UTF-8 bytes per statement, 64 bindings, 256 rows per query and 65,536 bytes per migration declaration, call or reply. Excess rows are rejected, not truncated. Use indexed predicates, bounded fields and `LIMIT` for pagination. A single PostgreSQL protocol message larger than 256 KiB, including a row before conversion to JSON, causes the host to retire the connection and withdraw readiness rather than buffer an unbounded result. These are wire limits, not a cap on database memory or execution cost. The PostgreSQL connection uses a five-second connection/lock timeout and a 30-second statement timeout; the host request deadline can expire first.

## Test against a real server {#testing}

Create another empty, disposable database, owned by a role allowed to create tables in `public`. Set `HUM_TEST_POSTGRES` to its connection URL in the test environment; **never use an application database**. From the framework checkout run:

```
node --test tests/postgres.test.mjs
```

To test compiled routers too, set `HUM_TEST_DISPATCH`, `HUM_TEST_CATALOG` and `HUM_TEST_JOBS` to **different**, empty disposable PostgreSQL databases and run `./hum test`. The shared jobs test also needs a disposable `HUM_TEST_REDIS`. The tests create and remove tables; do not point any of them at real data.

The integration test uses multiple real connections and exercises concurrent migration startup, bound values, exact migration history, rollback and result limits. It refuses a populated public schema and drops its own test tables afterward. Without `HUM_TEST_POSTGRES` the live-server test is skipped.
