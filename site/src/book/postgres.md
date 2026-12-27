# PostgreSQL

A SQL router can use a dedicated PostgreSQL database instead of a SQLite file. Its handlers keep the same Database API, parameter bindings and request transaction. Choose the database at deployment; Hum does not translate schemas or copy data between engines.

## Connect an application {#configure}

This section covers the Node host. Without Node, use [a private local socket](native.html#postgres), [loopback TCP for a disposable database](native.html#postgres-tcp), or [the native TLS connector](#native-tls) below.

In a standalone hosted project, run `./hum add postgres`, or generate it with `hum new --hosted --sql --postgres shift`. In a framework checkout, run `npm ci --ignore-scripts`. SQLite-only applications do not need the `pg` driver. Use a supported PostgreSQL server and a dedicated database owned by an application role, not a superuser or an account shared with other apps. For example, as an administrator in `psql`:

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

## Connect native SQL over TLS {#native-tls}

The optional connector exposes **only a Unix socket** to the Rattle app and opens one verified PostgreSQL TLS session per native SQL connection. It uses Go and the pinned pgx driver, not Node, a SQL translator or a second connection pool. The connector requires a trusted CA, a matching certificate DNS name (or IPv4 SAN), and channel-bound SCRAM-SHA-256 authentication. Plaintext, trust, MD5 and cleartext password authentication are not fallbacks. This protects the **database** link; it does not add HTTPS or user authentication to the native HTTP listener.

1. On the upstream server, enable TLS and use a `hostssl` rule requiring `scram-sha-256` for the application role, database and connector network. Disallow unintended non-TLS access in `pg_hba.conf`. Set `password_encryption` to `scram-sha-256` before setting the password with `\password`. Use a dedicated empty database and non-superuser role as [above](#configure). The role and database must match `serve_postgres`: both are `hum` for the records example. No untrusted role should be able to create objects in `public`.
2. Provision a **regular file outside the project** containing only the password, optionally followed by one LF (no CR, maximum 4096 bytes). Never put the password in a URL, environment variable, command argument or Dockerfile. The connector runs as container UID 65534. Grant that UID read access; for example, on a local Docker host, keep the password file mode `0444` **inside an operator-owned `0700` directory**, with no other ACLs granting access. Alternatively use mode `0400` owned by the mapped connector UID. Supply the issuing CA as a separate readable PEM file. Both files are mounted read-only in the connector only.
3. Build the application once, then start the connector and listener. Use absolute file paths on the Docker daemon host. `HUM_PG_PORT` defaults to `5432`; `HUM_PG_NETWORK` defaults to `bridge`. To reach a database container by DNS alias, set it to the name of an existing user-defined bridge network.

```
./hum build examples/api
export HUM_PG_HOST=db.example.org HUM_PG_USER=hum HUM_PG_DATABASE=hum
export HUM_PG_CA_FILE="$HOME/secrets/db-ca.pem" HUM_PG_PASSWORD_FILE="$HOME/secrets/hum.password"
./hum pg-tunnel up records || exit 1
HUM_NATIVE_PG_TUNNEL=records ./hum native examples/api 4317
```

`up` builds only the connector from pinned inputs and prints a fresh private Docker volume name **after** a real verified login. Only one connector may own a given instance name. The app mounts its socket volume read-only at `/pg` and receives neither certificate material nor credentials. Treat access to the socket like access to the database role: never share the volume with other apps. Only the configured role/database and Hum's native startup parameters are accepted. UTF8, `search_path=public`, standard-conforming strings, a five-second statement timeout and a two-second lock timeout apply from startup, including migrations. Established sessions forward the PostgreSQL wire stream; the connector never retries a query or a commit.

The upstream `application_name` is `hum-native` by default. With [reserved read sessions](native.html#readers) it is `hum-native-reader` or `hum-native-writer`. Opting into `HUM_NATIVE_PG_BURST` adds [`hum-native-flex` sessions](native.html#burst). These labels are for monitoring, not authorization. Recreate an older connector with `down` and `up` before enabling these modes.

`HUM_NATIVE_PG_TUNNEL=records` selects an existing **running** connector by name. Alternatively, pass the output of `./hum pg-tunnel socket records` as `HUM_NATIVE_PG_SOCKET`; do not set both. Stop the app before running `./hum pg-tunnel down records`, which removes the connector and its socket volume, not the database. To rotate the password, CA or client identity, stop the app, run `down`, replace the files, run `up` again and restart the app. The name can stay the same; the volume changes.

### Require a client certificate as well as a password

Before `up`, set both variables below, or leave both unset for the usual server-verified TLS and SCRAM connection:

```sh
export HUM_PG_CLIENT_CERT_FILE="$HOME/secrets/hum-chain.pem"
export HUM_PG_CLIENT_KEY_FILE="$HOME/secrets/hum.key"
```

The certificate file is PEM: the client leaf first, then any intermediate certificates. Supply its matching **unencrypted PEM private key** in a separate file. Use the same private directory or file permissions as for the password, with absolute paths to regular, non-symlink files readable by the connector UID. The files are mounted read-only, never copied into the image. A missing half, unreadable file or mismatched pair prevents startup.

On PostgreSQL, set `ssl_ca_file` to the CA trusted to issue **client** identities. On the applicable `hostssl` rule, use `scram-sha-256 clientcert=verify-full`; for example, for role/database `hum` within the connector's actual subnet:

```
hostssl hum hum 10.20.30.0/24 scram-sha-256 clientcert=verify-full
```

Choose a certificate whose common name matches the PostgreSQL role, or configure an explicit server-side identity map. Rule order matters: do not let a broader rule match first. The connector requires the server to request a client certificate and requires a certificate to be sent. Only the server can enforce how it validates that identity. The client still checks the **server** CA and SAN and requires channel-bound SCRAM with the password. PostgreSQL `cert` authentication alone is not supported.

### Use an alternate endpoint at connection startup

Set `HUM_PG_FALLBACK_HOST=db-b.example.org` before `up` to allow **one alternate**. Both endpoints use the same `HUM_PG_PORT`, database, role, password, CA and client identity. Use one distinct DNS hostname or IPv4 address per setting, not a URL, list or `host:port`. Each server certificate must match the endpoint used: the alternate is never verified against the primary's name. Both endpoints must serve the same logical, writable database. Hum does not check replication state, promote a standby, route reads to replicas or prevent split brain; those are deployment responsibilities.

The startup probe and each **new** native connection try the primary first. A DNS failure, TCP refusal or TCP connect timeout can lead to the alternate. Both attempts share a five-second deadline; with an alternate the primary gets at most half of that budget for DNS and TCP. Once TCP connects, a TLS, certificate, SCRAM, database login or protocol failure **ends the attempt**. A server that accepts TCP but stops responding does not trigger fallback. There is no plaintext or weaker-credential retry. An established session never changes endpoints: a lost write or commit can have an unknown outcome. Reconcile the operation before resubmitting it.

To exercise both modes and the rejection cases from a checkout, build `examples/api` and run `HUM_TEST_NATIVE_TLS=1 node --test tests/pg-tunnel.test.mjs` with Docker and OpenSSL available. The test uses isolated databases and its own certificates; it never needs production credentials.

## Size the connection pool {#pool}

By default a single Rattle worker and PostgreSQL connection handle every request. To let reads proceed while a write is running, build a [Dispatch project](dispatch-app.html#start), set `HUM_DATABASE` and run:

```
HUM_READERS=2 ./hum serve
```

This opens three long-lived database sessions. The writer handles mutations and background work. Each extra worker owns a connection to the same database, not a lagging replica. Hum sends GET, HEAD and OPTIONS to the next available reader. Every statement in a request uses that worker's connection until commit or rollback. An overlapping read can see an older committed snapshot. A new request after a successful write sees that change or a later commit.

For independent writes, set `HUM_WRITERS` to the **total** number of writers (1–8, default 1). Set `HUM_READERS` to the number of extra read-only workers (0–8, default 0). For example, `HUM_WRITERS=4 HUM_READERS=2 ./hum serve` opens six connections. Each Rattle worker has a dedicated asynchronous connection in the host. There is no extra SQL process for PostgreSQL. Budget these **per host**, including during rolling upgrades. Connect directly or use a session-mode proxy.

When every writer is busy, mutations wait in one FIFO queue for the next free writer. A slow write cannot strand queued requests behind its connection while another writer is idle. Dedicated readers have their own queue. Without dedicated readers, reads use that same pool but still run in read-only transactions. The first writer alone schedules jobs. Shutdown waits for every lane, even when a client disconnects. A lost worker or connection withdraws readiness. Restore connectivity and watch [automatic pool recovery](operations.html#recovery); restart explicitly if startup never succeeded. SQLite, snapshot and non-SQL routers reject multiple writers.

## Handle conflicting writes {#conflicts}

The default conflict body is JSON. A form handler can attach `response.on_conflict(|ui| { ui.text("Not saved. Reload before trying again."); })` to supply a `409` page instead. It is rendered before the commit decision, counts toward the response frame limit and must not rely on any changes having succeeded. See [the journal’s edit flow](fieldnotes.html#conflicts).

Two simultaneous requests can read the same draft. If they both try to publish it, a serializable transaction can fail during a statement **or at commit**. A confirmed PostgreSQL serialization failure (`40001`), deadlock (`40P01`) or lock timeout (`55P03`) returns `409` with a transaction conflict error. Hum rolls back the rejected change, suppresses its channel publication and keeps the connection available. No handler is replayed.

Read the latest state before deciding whether to resubmit. A network failure during commit is different: the outcome may be unknown. Do not assume that a missing reply, a `503`, or a lost connection means the write did not happen. Use stable operation IDs for external effects. Increasing the pool can help disjoint rows, but will not make a shared sequence row or a contested balance independent.

Each connection uses up to 64 statement names, distinguishing the casts needed for integer parameters. Statements with text or null bindings run without a saved name so PostgreSQL infers types from the current schema. Later statements and SQL with quoted literals also run unnamed. If PostgreSQL rejects a changed result type, the request fails without replay. That connection retires its saved application plans together because one schema change can affect multiple queries. Later requests use fresh names or unnamed statements. Each read-only transaction also caches its first eight distinct successful queries, including bindings. A repeated, byte-identical call uses the cached result and still counts toward the 128-call limit. Commit and rollback discard these results. Write transactions never cache rows, so a second query can see the handler's own changes. This is not an HTTP response cache.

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

The first SQL call starts a repeatable-read, read-only transaction for reads or a serializable transaction for writes. Hum sends `BEGIN` and the first statement in one [extended-protocol batch](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-PIPELINING) with a single trailing `Sync`. PostgreSQL executes them in order and skips the dependent statement if `BEGIN` fails. A request that does not issue SQL skips the transaction. A rejected statement poisons the whole request, even if the handler ignores it. An error response rolls back earlier writes. A constraint error or serialization conflict at commit is never reported as success. Hum does not automatically run the handler again: it might also have performed external work. Treat a dropped connection during commit as an unknown outcome; check an application idempotency key before retrying.

The same public limits apply to both drivers: 128 migration steps, 128 SQL calls per request, 8,192 UTF-8 bytes per statement, 64 bindings, 256 rows per query and 65,536 bytes per migration declaration, call or reply. Excess rows are rejected, not truncated. Use indexed predicates, bounded fields and `LIMIT` for pagination. A single PostgreSQL protocol message larger than 256 KiB, including a row before conversion to JSON, causes the host to retire the connection and withdraw readiness rather than buffer an unbounded result. These are wire limits, not a cap on database memory or execution cost. The PostgreSQL connection uses a five-second connection/lock timeout and a 30-second statement timeout; the host request deadline can expire first.

[`execute_batch`](sql.html#pipeline) sends several parameterized writes in a single exchange with one trailing `Sync`. If the batch opens the transaction it also includes `BEGIN`. PostgreSQL skips later commands after a statement error. The host accepts a batch only after receiving one affected-row count per write, in order, and confirmation that the transaction is still open. A zero-row update is a successful command, so check counts before returning a success response. Commit is still a separate, confirmed operation. Batched writes use unnamed statements and do not occupy application plan slots.

## Keep an older release available during an expansion {#compatible-rollout}

Normally an older SQL router refuses a database with even one additional migration. To keep an **older application on an alpha.21-or-newer Node host** available across one reviewed expansion, set `HUM_MIGRATIONS_COMPAT` **only on that older deployment**. The value is an absolute path to the next release’s complete JSON migration declaration, not a version number or a list of allowed IDs. This does not change native listeners or add the feature to already deployed alpha.20 release images.

**Export and review.** Back up the database. In strict mode (variable unset), bring it to the older binary’s full ledger. From the **built candidate** in its own checkout, export the actual compiled steps, not a generator plan or hand-written SQL file:

```sh
./hum migrate app --manifest > next-migrations.json
```

This prints an array of `{id, sql}` objects without connecting to a database. The file can contain application SQL and seed data; protect it accordingly. The limit is 128 steps and 65,536 bytes of compact JSON, with at most 128 KiB on disk including formatting.

Compare it with `./hum migrate app --manifest` from the older build. All old steps must have the same position, ID and SQL text, including whitespace. Review **every** additional statement and test both builds against an expanded copy of the database. The extra steps may create ordinary tables, create non-unique indexes on named columns, or add `TEXT`, `INTEGER`, `BIGINT` or `REAL` columns. An added column must be nullable or have a quoted string or integer default; a column `CHECK` is allowed. Use plain, unqualified identifiers. Renames, drops, unique indexes, data backfills and seed inserts are not eligible. Existing embedded history is not reclassified.

Eligible SQL is **not proof of application compatibility**. For example, an added column can break `INSERT … VALUES` without a column list, change a `SELECT *` result, or reject an old write via a new constraint. Check reads, writes, jobs, locks and the data written by the new release before approving a rollback. If either binary needs a backfill or a destructive change first, use a separate rollout or maintenance window.

**Prepare the older hosts.** Mount the approved file read-only from an operator-controlled directory. Restart **all older hosts** with the file, for example:

```sh
HUM_MIGRATIONS_COMPAT=/run/secrets/hum_migrations ./hum serve app
```

Wait for readiness before deploying the candidate. The host reads its manifest once per process and uses that same approval on every SQL connection and automatic pool recovery. It accepts exactly the complete older ledger or the complete next ledger; a missing ledger, partial suffix, changed step or extra step fails closed. It never initializes the database or applies a migration in this mode. This checks recorded history, not arbitrary schema or data changes made outside Hum. An already open session does not monitor DDL or enforce what another deployment can migrate.

**Apply from the candidate.** Without `HUM_MIGRATIONS_COMPAT`, apply `./hum migrate app` from the verified new build to the same database, or start it normally. PostgreSQL commits the expansion and its ledger together. For SQLite, stop the host first: compatibility supports reopening the same file, not simultaneous hosts sharing its exclusive lock. On the older build, `./hum migrate app --status` or `--check` with the manifest shows future steps as `reviewed-only` before expansion and `reviewed-applied` after it. They are never reported as pending work for that build.

**Shift traffic after readiness.** To return to the older build, retain **that same** manifest on its host; rollback changes the running application, **not** the database. Once the rollback window ends, retire those hosts and remove the setting. Keep normal strict checks on the new release. A later expansion needs a new review; never edit the migration ledger to force a match.

## Test against a real server {#testing}

Create another empty, disposable database, owned by a role allowed to create tables in `public`. Set `HUM_TEST_POSTGRES` to its connection URL in the test environment; **never use an application database**. From the framework checkout run:

```
node --test tests/postgres.test.mjs
```

To test compiled routers too, set `HUM_TEST_DISPATCH`, `HUM_TEST_CATALOG` and `HUM_TEST_JOBS` to **different**, empty disposable PostgreSQL databases and run `./hum test`. The shared jobs test also needs a disposable `HUM_TEST_REDIS`. The tests create and remove tables; do not point any of them at real data.

The integration test uses multiple real connections and exercises concurrent migration startup, bound values, exact migration history, rollback and result limits. It refuses a populated public schema and drops its own test tables afterward. Without `HUM_TEST_POSTGRES` the live-server test is skipped.
