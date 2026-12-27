# Linux CLI and browser sign-in

Run the On-call incident API or [Roster’s organization directory](roster.html) on a private Linux host. The Rattle app can [manage accounts](#app-accounts) and [serve PostgreSQL directly](#standalone). Choose a separate driver for [SQLite](#sqlite-driver) or [password-authenticated PostgreSQL](#pg-bridge). The CLI also handles checked development builds and offline recovery. An optional gateway handles browser sign-in and private files.

## Start the prebuilt service {#run}

On a trusted **x86-64-v3 Linux** machine, download the [Linux bundle](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/hum-linux-amd64.tar.gz) and [SHA256SUMS](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/SHA256SUMS) from [alpha.32](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.32). Use a new directory, a regular user and a local filesystem. Keep the applications, build cache and loopback network private. Rattle is experimental; do not expose this example to the Internet.

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
  tar -xzf hum-linux-amd64.tar.gz &&
  cd hum-linux-amd64
./hum --version
cd incidents
../hum routes --json
../hum openapi > oncall.json
mkdir -m 700 ../state
export HUM_NATIVE_SQLITE="$(cd ../state && pwd -P)"
../hum migrate --status
../hum migrate
../hum migrate --check
../hum serve 4317
```

Visit `http://127.0.0.1:4317/` and [open an incident](gin.html#api). This first launch is anonymous. Stop it before enabling accounts. Use the same state directory after restarting. `--check` exits 2 for pending changes. Inspect `--manifest` offline before applying changes; [back up a stopped database](native.html#sqlite) before upgrades.

**Which executable?** `../hum` is the compiled CLI. It links the SQLite driver and starts one Rattle process over a private Unix socket. No separate driver installation, Bash, Python, Node, Docker or compiler is needed for these commands. The shell snippets set paths and run utilities, not the application. The project's own `./hum` is the portable Bash launcher. Keep the release licenses and `incidents/rattle-licenses.tar.gz` with the binaries.

## Create and build a project {#build}

From the extracted `hum-linux-amd64` directory, keep `starters/` beside the CLI. Preview or create a project offline. For offline builds on supported Linux/amd64 systems, use `hum toolchain install` with the [listed prerequisites](index.html#prerequisites), or configure [a trusted local compiler](native.html#local-rattle). Only run trusted projects.

```sh
./hum new --list
./hum new --oncall --dry-run desk
./hum new --oncall desk
cd desk
export HUM_LOCAL_RATTLE=/absolute/path/to/rattle
../hum doctor
../hum check
../hum routes --json
```

`doctor` checks project inputs, local dependencies, Bazel, compiler files, license inputs and the permissions of configured key and SQLite paths. It does not run the app, connect to a database or print setting values. `check` builds the project and runs the Hum library tests. `build` skips those tests. Both publish the executable only after a successful build with a nonempty Rattle verdict. Use the project launcher for model generation, managed packages and container builds.

## Test and pack a Linux executable {#pack}

From `desk` above, create `tests/contract.test.sh`. This example uses Bash and `jq` on the build machine. The script checks the API exposed by the executable, not a saved copy of the schema.

```sh tests/contract.test.sh
set -euo pipefail
"$HUM_TEST_APP" openapi | jq -e '
  .paths["/api/incidents"].post.responses["201"] != null and
  .paths["/api/incidents/{id}/transition"].post.responses["409"] != null
' > /dev/null
```

`../hum test` runs the checked build, probes the router and runs regular `tests/*.test.sh` files in name order from the project root. The first failure stops the run. The checked app stays installed even if a script fails. Use `$HUM_TEST_APP` inside scripts: it pins this build for the entire test run. Only trusted projects should run with your environment. No scripts means no Bash step.

```sh
../hum test && ../hum pack ../desk.tar.gz
mkdir -m 700 ../release
cd ../release
tar -xzf ../desk.tar.gz && sha256sum -c SHA256SUMS
./app routes --json
```

Use an unchanged checkout and a new filename in an existing physical directory. `pack` runs its own checked build and command probe, **not** the project scripts. It will not overwrite a file. Only `app`, the project `LICENSE`, Rattle licenses and notices, and `SHA256SUMS` ship. The checksums detect damage, not a malicious replacement. Verify the archive’s source before extracting it. Provide credentials and data separately, then [run the app](#standalone) with `app=./app`. The archive does not include a SQLite driver, PostgreSQL helper or gateway.

## Rebuild on save {#dev}

Inside an editable project with the toolchain configured, run `../hum dev 4317`. For a SQL starter, first set its database and any required keys. The compiled CLI checks the project, watches `app`, `lib` and workspace inputs, and starts a checked revision on loopback. A newer edit cancels an outdated check. The running child uses the executable that passed, even if another terminal runs `build`.

For faster checks between saves, run `HUM_BAZEL_SERVER=1 ../hum dev 4317` to reuse Bazel’s in-memory analysis. A server started by Hum shuts down after 60 idle seconds, or you can run `bazel shutdown` in the workspace. Without this option Hum starts a fresh Bazel process for each check.

During a check or after a failure, the port serves a `503` diagnostic page instead of the last app. The page refreshes every two seconds. A failed check shows a bounded hint and a source location when available, not raw compiler output. Use `../hum check` in a trusted terminal for the full report. Save a fix to restart. The app itself is not proxied or injected with a reload script; refresh an already open app page manually. Ctrl-C stops the watcher and app. In-memory state resets on restart. Use a disposable development database because startup applies migrations.

`../hum serve` runs the last published build without watching. The portable project launcher’s `./hum watch` is a different workflow: it keeps the previous app serving on compilation failure.

## Run a Rattle executable alone {#standalone}

From `incidents`, inspect the application without any database. For a trusted private PostgreSQL endpoint on loopback, use a dedicated `hum` database and `hum` role. Do not enable trust on a shared machine. Unset SQLite and unrelated hosted options first.

```sh
app=.hum/bin/app/app
"$app" routes --json
"$app" openapi > oncall.json
"$app" migrate --manifest
unset HUM_NATIVE_SQLITE
export HUM_NATIVE_PG_PORT=5432
"$app" migrate --plan
"$app" migrate
"$app" serve 4317
```

No CLI, gateway or Go database process sits on this request path. The application parses options and owns HTTP, transactions and the wire connection. A memory-only app can use `serve` without a database setting. For a database requiring a password, use [the TLS helper](#pg-bridge) instead of this port. Rebuild older programs before using new commands. Keep the runtime licenses with any distributed executable.

## Inspect and stop a running app {#control}

On Linux, opt in **before** starting a rebuilt Rattle app. This example uses a memory-only counter. Wait for the `hum.native` JSON record with `"state":"ready"` on standard error before sending signals. Send them to the app process, not the gateway, a shell wrapper or a database supervisor.

```sh
HUM_NATIVE_CONTROL=1 HUM_NATIVE_WORKERS=4 HUM_NATIVE_MAX_BODY=4096 \
  HUM_NATIVE_MAX_REQUESTS=32 ./app serve 4317 &
pid=$!
```

```sh
kill -USR1 "$pid"  # report current counts on standard error
kill -TERM "$pid"  # stop accepting work
wait "$pid"
```

`SIGUSR1` reports `running` without adding a management route. `accepted` counts connections since startup; `active` counts sockets still held by workers, including idle keep-alive connections and live streams. `accept_backoffs` counts temporary pauses admitting connections under [descriptor or memory pressure](native.html#connections). If it rises, check the process file limit, open sockets and host resources before increasing traffic.

`dispatched` and `in_flight` count HTTP dispatches to the app and those still running. `completed` counts fully written ordinary HTTP replies, including errors rejected before dispatch. `client_errors` and `server_errors` count completed 4xx and 5xx replies. Streams and individual WebSocket messages are not completed HTTP replies. Counts are process-wide, sampled independently and reset at restart. The records contain no request targets, headers or bodies.

`SIGTERM` and `SIGINT` report `draining`. Workers stop admitting requests, discard partial and queued requests, disconnect live subscribers and let admitted handlers finish. Ordinary responses keep their two-second write budget. A slow synchronous handler or running job is **not** forcibly interrupted. Allow for database timeouts and handler duration in the supervisor's shutdown deadline. `stopped` follows worker exit. Check the process exit status before running offline recovery.

With control off (the default), the app does not subscribe to these signals. **Do not send `SIGUSR1` to an unconfigured app**: the default action may terminate it. Control needs a Linux signal descriptor and must start before any application-created threads. [HTTP limits](native.html#limits) work independently of signal handling.

## Keep local data without a launcher {#local-storage}

Stop the [prebuilt board](native.html#prebuilt). In its directory, start a fresh terminal with no SQL or hosted settings. The following commands create a private snapshot and session store, not a database. Keep the new key outside your project.

```sh
umask 077
mkdir -m 700 "$HOME/board-data"
root=$(cd "$HOME/board-data" && pwd -P)
mkdir -m 700 "$root/keys" "$root/tasks" "$root/sessions"
export HUM_NATIVE_KEYS="$root/keys/accounts"
./app account add editor "$HUM_NATIVE_KEYS" > "$root/keys/editor"
export HUM_NATIVE_STORE="$root/tasks"
export HUM_NATIVE_SESSION_TTL=900 HUM_NATIVE_SESSION_DIR="$root/sessions"
HUM_NATIVE_LOGIN=1 ./app serve 4317
```

Open `http://127.0.0.1:4317/_hum/native/login` and sign in with the editor key. Add a task, stop the process and repeat **only the last command** in the same terminal. The task remains, and the [session](native.html#native-sessions) remains usable until it expires or is revoked. The key never belongs in a URL. Omit the session settings and login flag for raw bearer access only.

`HUM_NATIVE_STORE` needs a snapshot-capable app and cannot accompany a SQL endpoint. A keyed app with [binary object routes](native.html#objects) can also use `HUM_NATIVE_UPLOAD_DIR`. Use separate, non-nested, physical absolute directories owned by the process user, mode `0700`, on local storage. Keep credentials and socket paths outside them. Each directory has a single owner while serving. These settings apply to the app’s `serve` command; the container entry point still expects fixed mounts.

## Manage accounts with the app {#app-accounts}

Stop the service before editing keys. From `incidents`, create a fresh private directory outside the project. The app needs no database or other programs for these commands. Redirect each new secret into a new private file and deliver it securely.

```sh
umask 077
app=.hum/bin/app/app
mkdir -m 700 ../credentials
export HUM_NATIVE_KEYS="$(cd ../credentials && pwd -P)/keys"
"$app" account add operator "$HUM_NATIVE_KEYS" --roles ops > ../credentials/first
"$app" account list "$HUM_NATIVE_KEYS"
"$app" account id operator "$HUM_NATIVE_KEYS"
"$app" account rotate operator "$HUM_NATIVE_KEYS" > ../credentials/replacement
"$app" account id operator "$HUM_NATIVE_KEYS"
```

Both `id` calls print the same public subject. Only the replacement key works after restart. Use `account roles operator "$HUM_NATIVE_KEYS" --roles -` to remove all roles without changing the key. Removing a user and adding the name again creates a new subject. You cannot remove the last account. These commands and the CLI share the [account file, lock and rotation bindings](native.html#accounts). Back up the complete directory securely. Restart the keyed app and gateway after edits.

## Run SQLite separately {#sqlite-driver}

For one-command startup, keep using [the CLI](#run). To supervise the database driver and Rattle app independently, run `hum-sqlite` in the foreground. It links Go and SQLite’s C engine and does not start a child. Start in the extracted bundle, using new, private directories:

```sh
umask 077
mkdir -m 700 data channel
export HUM_NATIVE_SQLITE="$(cd data && pwd -P)"
export HUM_NATIVE_SQLITE_SOCKET="$(cd channel && pwd -P)/db.sock"
./hum-sqlite listen
```

In another terminal under the same Unix account, from the bundle, pass the **socket only** to the Rattle program:

```sh
unset HUM_NATIVE_SQLITE HUM_NATIVE_PG_PORT HUM_NATIVE_PG_SOCKET
export HUM_NATIVE_SQLITE_SOCKET="$(cd channel && pwd -P)/db.sock"
cd incidents
app=.hum/bin/app/app
"$app" migrate
"$app" migrate --check
"$app" serve 4317
```

Use a physical, absolute socket filename of at most 107 bytes, not a directory. The `0600` socket and its `0700` directory must belong to the caller. Keep all ancestors non-replaceable. The driver handles one app connection at a time. It rolls back an unfinished transaction before accepting the next client. The app does not replay a lost write: check the stored state after a `503` and restart the app to reconnect. Stop both processes before [backup or restore](#backup); the driver holds a recovery lock even between sessions. A clean shutdown removes the socket. Do not move, replace or reuse its path until the driver has exited. After a crash, check for a surviving listener before removing a stale entry.

## Back up and restore SQLite {#backup}

Stop the app and any other database users. From `incidents`, with `HUM_NATIVE_SQLITE` set to its existing private directory and PostgreSQL settings unset, choose a new snapshot name and a separate empty destination:

```sh
root=$(cd .. && pwd -P)
mkdir -m 700 "$root/backups" "$root/recovered"
../hum backup "$root/backups/oncall.hum"
export HUM_NATIVE_SQLITE="$root/recovered"
../hum restore "$root/backups/oncall.hum"
../hum migrate --plan
../hum migrate --check
```

Use a trusted local filesystem. Neither command overwrites an existing target. Hum checks the SQLite image and migration history against the built app before publication. A snapshot is a versioned Hum file, not a directly usable SQLite database. The checksum detects damage, not malicious replacement. Encrypt backups separately. Include key bindings, identity records and file storage in a coordinated recovery plan; they are not in this file. Verify restored records before changing the service path. For PostgreSQL use the database’s own backup and recovery tools.

Choose one of the [native starters](native.html#project). For PostgreSQL, unset `HUM_NATIVE_SQLITE` and set `HUM_NATIVE_PG_PORT` for an isolated [loopback database](native.html#local-rattle). The compiled CLI accepts worker, pool, reader, burst and [timing](native.html#timing) settings. The direct connection does not negotiate passwords or TLS. Do not grant trust to other local users. SQLite owns one database exclusively; use PostgreSQL for overlapping deployments.

## Invite an operator {#invite}

Stop the anonymous listener. From `hum-linux-amd64`, use a fresh private directory for credentials, a separate one for password records and another for files. These commands assume the example paths contain no JSON escapes. Keep this directory tree out of source control.

```sh
umask 077
root=$(pwd -P)
mkdir -m 700 secure accounts files
./hum account add operator "$root/secure/keys" --roles files,ops > /dev/null
cat > secure/edge.json <<JSON
{
  "port": 4317, "backendPort": 4318,
  "keyFile": "$root/secure/keys", "probeUser": "operator",
  "identity": {"directory": "$root/accounts", "ttl": 1800},
  "objects": {"directory": "$root/files"}
}
JSON
./hum-edge invite "$root/secure/edge.json" operator > secure/invitation
cd incidents
HUM_NATIVE_SQLITE="$root/state" HUM_NATIVE_KEYS="$root/secure/keys" ../hum serve 4318
```

In another terminal, from `hum-linux-amd64`, start the gateway **after** the keyed app is ready:

```sh
./hum-edge serve "$(pwd -P)/secure/edge.json"
```

Go to `http://127.0.0.1:4317/`, choose **Use an invitation**, enter `operator`, the secret in `secure/invitation` and a new password. Then sign in. Send the invitation privately and remove the saved copy after enrollment. Issuing another invitation invalidates the previous code for an unenrolled account. Passwords use Argon2id and must be at least 12 characters and at most 1,024 bytes. An invitation is single-use, not a password reset.

Visit `/_hum/edge/account` to sign out, revoke all your browser sessions or change a local password. A password change signs out all sessions. Cookies are HTTP-only and SameSite Strict. Sessions last up to 3,600 seconds by default and disappear when the gateway stops. One gateway supports 256 sessions, one simultaneous password operation and 30 authentication attempts per minute across all users. Run one gateway per identity directory. Browser cookies are not isolated by port: use a dedicated host without untrusted loopback services.

Keep exactly one [native key](native.html#accounts) per user. The gateway supplies a bearer key to Rattle, never a caller's cookie or role headers. All signed-in operators share the incident queue. Only `files` can transfer personal files and only `ops` can read gateway metrics. Neither role grants access to another user's files.

Stop both processes before changing keys or roles. Run `./hum account rotate operator "$root/secure/keys" > /dev/null` from the bundle root. This keeps the account ID, password and private files. Back up the entire private key directory, including the `.owner` files. Hand-editing a credential does not preserve this binding. Removing and re-adding a username creates a new account ID without deleting the old records. Avoid reusing names: the incident timeline records usernames, not account IDs.

## Sign in with OpenID Connect {#oidc}

Register a confidential OAuth client with an HTTPS OpenID Connect issuer. For the example port, register exactly `http://127.0.0.1:4317/_hum/edge/callback`. Add an `oidc` object under `identity` in the private configuration, using these fields:

`issuer`, `clientId`, `clientSecret`
: Use the exact issuer URL and credentials from your provider. Discovery, authorization, token and key endpoints must use HTTPS. The provider must support authorization code flow with PKCE S256 and the loopback callback.
`subjects`
: Run `./hum account id operator "$root/secure/keys"`. Map each exact, stable `sub` claim to the corresponding **64-character account ID** from this command, not the username or key. Remove stale mappings before starting the gateway. Do not use an email address or trust a role claim. The local key file controls access. No local password or invitation is needed for this flow.

Restart the gateway. Choose **Sign in with OpenID Connect** and then **Continue to application**. Hum binds a five-minute flow to the initiating browser, checks state, nonce, issuer, signature, audience and expiration, and limits pending flows to 64. Do not log callback URLs, authorization codes, configuration files or cookies. Signing out of Hum does not sign out of the provider.

## Transfer private files {#files}

After signing in with `files`, POST a raw body or one multipart field named `file` to `/_hum/edge/files`. For example, from the browser console on this application's origin:

```js
const data = new FormData();
data.set('file', new Blob(['Payments recovered\n'], {type: 'text/plain'}), 'report.txt');
const reply = await fetch('/_hum/edge/files', {method: 'POST', body: data});
if (!reply.ok) throw new Error(`Upload failed: ${reply.status}`);
const file = await reply.json();
const download = await fetch('/_hum/edge/files/' + file.id);
if (!download.ok) throw new Error(`Download failed: ${download.status}`);
console.log(file.name, file.size, await download.text());
```

`201` returns `id`, `name`, `content_type` and `size`. Save the ID. GET and HEAD check the role and current owner, then return a binary attachment. No public links or listing. The file store is separate from the incident timeline; a database rollback cannot undo an upload. Omit `objects` to disable these endpoints.

Each upload accepts up to 32 MiB plus 16 KiB of multipart overhead. Four transfers can run at once. Excess transfers get `429`; oversize payloads get `413`. Local storage stages the body before publishing without replacement. Set disk quotas and retention rules separately. The transfer limit is not a storage quota.

**S3-compatible storage.** Replace `objects.directory` with `objects.s3`. Set `endpoint` to the service origin without a path, `bucket` to an existing private bucket, `region`, `accessKeyId`, `secretAccessKey` and optionally `sessionToken`. Use HTTPS except for a disposable server on `http://127.0.0.1`. Explicit credentials need object reads and conditional writes under `hum-edge/v1/`. The backend must support path-style requests, Signature Version 4, object metadata and `If-None-Match: *`. Hum does not create buckets or change ACLs. A signed upload spools to a private temporary file while hashing, then sends a single PUT; reserve local space even with S3. Switching backends does not migrate files.

## Use TLS on loopback {#tls}

Add `"tls":{"certFile":"/srv/private/loopback.crt","keyFile":"/srv/private/loopback.key"}` to the gateway configuration. Use absolute paths, caller-owned `0700` directories and regular, single-link `0400` or `0600` PEM files. Supply a matching key and a valid server certificate for **IP address 127.0.0.1** with the served chain in leaf-first order. Install trust in the client; do not bypass certificate verification.

Restart, open `https://127.0.0.1:4317/` and register the HTTPS callback with the identity provider. The gateway accepts TLS 1.2 or later on this listener, checks the HTTPS origin and marks cookies Secure. There is no HTTP redirect, ACME client or certificate hot reload. The private hop to each Rattle listener remains HTTP. This does not enable database TLS.

## Switch listeners without replaying writes {#switch}

`GET /livez` checks the gateway. `GET /readyz` requires the app to reject an anonymous probe with `401` and answer a keyed database check with `204`. An operator with `ops` can inspect `/_hum/edge/metrics` for the active port, requests, active and draining counts, backend failures, accepted switches and rejected switches. `drainingByPort` counts unfinished requests admitted **before** a switch, by their original port. It includes every outstanding generation even if a port becomes active again. A metrics request itself counts as active. During an outage, `kill -USR1 "$edge_pid"` prints the same counters and failover reasons to the gateway’s standard error without contacting the app or including keys.

For a rolling update, run two compatible On-call builds against the **same PostgreSQL database** and key file. Check the migration history first. Do not run two listeners on one SQLite directory. Start the next build on a new private loopback port and test it directly. In `secure/edge.json` change **only** `backendPort`, preserve its private mode, then send `SIGHUP` to the gateway process.

The gateway checks readiness and requires `/edge/identity` and `/edge/subject` to reject anonymous access and return the exact username and stable ID for each key. Both listeners must have the same rotation bindings. Rebuild older backends before upgrading the gateway. Review grants and schema compatibility separately. Failed validation leaves the original manual listener active. To switch back, restore the previous port and signal again. This changes routing, not database contents. Never reuse a port for an untrusted process.

**Rehearse the drain before retiring a process.** For example, leave a slow application request running on `4318`, start the replacement on `4319`, update the private config and run `kill -HUP "$edge_pid"`. Confirm a fresh request reaches `4319`. From a signed-in `ops` browser open `/_hum/edge/metrics?waitDrained=4318`. This read-only check uses the normal metrics permission; it neither switches a port nor sends a test write. It waits up to ten seconds after authorization. A `200` snapshot confirms the named port is neither serving new requests nor eligible for automatic promotion, and **all** of its admitted requests have finished. Other ports need not be idle. Let the slow request finish once, confirm the new `backendPort` in the snapshot, then stop the old listener. Coordinate configuration changes: that observation does not prevent another operator from selecting the port later, and it says nothing about clients that bypass this gateway.

A `408` means the wait expired; repeat the observation, **not** the application request. A `409` means the port is current, under consideration for a switch, eligible for failover, has an unconfirmed write, or the routing generation changed during the check. A `404` means this gateway has no record of that port. No error or missing response is clearance to stop. On `SIGINT`/`SIGTERM` the gateway stops admitting backend work and reports not ready while requests already admitted finish under the server’s shutdown deadline.

Closing the browser does not release a dispatched write. The gateway waits for the listener's final response headers under its own timeout. If the connection fails after dialing but before those headers, `unconfirmedWritesByPort` records the affected port and the drain check refuses clearance for the rest of this gateway process. Inspect the listener and stored state independently before retiring it. Another successful health check, switching back, or restarting the gateway cannot prove how the write ended. The gateway never replays it.

For a custom app, use `Router::edge_probes` with a database check and `Native::edge_probes()` as in [On-call](https://github.com/Hardt-LLC/hum/blob/main/examples/oncall/src/main.rt). Add the `/edge/metrics` and optional `/edge/files` role policies separately. With rate limits enabled the four exact, bodyless machine-key GET probes share 480 requests per minute per process. Queries, upgrades, file and metrics policy checks do not get this allowance. The gateway accepts ordinary HTTP requests with explicit lengths up to 64 KiB. Use the [native listener](streams.html#native-relay) directly for WebSocket upgrades and long-lived streams.

## Fail over between listeners {#failover}

This switches application processes, not PostgreSQL primaries. Use one writable PostgreSQL database, the same key directory and compatible app builds. Give the database a unique marker, for example `ALTER DATABASE hum SET hum.deployment_id = 'incident-west';`, then restart both listeners to pick it up. A matching label is an operator assertion, not proof that two databases have identical contents. Never reuse a marker on an independent clone.

Keep `backendPort` as the preferred starting port. Add `"failover":{"standbyPort":4319,"deploymentId":"incident-west"}` to the private configuration. Run both listeners before starting the gateway. Both must pass full validation including `/edge/deployment`, which checks the marker, standby state and default read-only setting. SQLite cannot participate.

**Planned handoff.** In the same private config, set `backendPort` to the desired active port and `failover.standbyPort` to the other member of the original pair. For example, to move from `4318` to `4319` and stop `4318` for service, set `"backendPort":4319` and `"failover":{"standbyPort":4318,"deploymentId":"incident-west","maintenance":true}`. Leave all other settings and keys unchanged; send `SIGHUP`. This selects the named port, not “the other port”. Promotion checks every identity and deployment binding, shares the monitor’s validation and 30-second switch limits, and records `lastSwitchReason: "operator_handoff"`. A refused handoff changes neither routing nor the existing maintenance setting; read the gateway log and fix the cause before repeating it.

After the switch, use the [port-specific drain check](#switch). With `maintenance: true`, automatic recovery **cannot** promote the standby: if the active fails in the meantime, new requests fail closed. Without maintenance, the old port is still a recovery target, even at zero in-flight requests. To restore redundancy, restart the standby, keep the active port selected in the config, remove `maintenance` (or set it to `false`) and send `SIGHUP`. Any future promotion still requires full validation. Restarting the gateway always requires both listeners to validate, including during maintenance.

The monitor waits two seconds between samples. The first failed active sample stops new dispatches with `503`; a sample older than 12 seconds also blocks admission. Already admitted requests finish on their original listener. Three consecutive failures trigger a full standby check. Recovery also requires full validation. Full checks are spaced at least 30 seconds apart per listener after startup, so a rejected candidate can extend the outage. A successful switch does not automatically switch back when the old port returns.

`/readyz` uses the latest monitor result without issuing more backend probes; `/livez` stays independent. After recovery, inspect `failover.state`, `reason`, `activeProbeFailures`, `candidateRejections` and `lastActiveFailureReason` in the authenticated metrics. Metrics also fail closed while dispatch is blocked. Gateway sessions survive listener switches, not gateway restarts. The gateway never replays a write. Read the incident or audit history after a lost response before submitting again.

## Connect to PostgreSQL over verified TLS {#pg-bridge}

Use the optional Linux `hum-pg` helper when your database requires TLS and a password. The [direct Rattle connection](#standalone) is a different mode: it does not implement TLS or password authentication. With the helper, Rattle still runs HTTP, SQL and transactions. One Go process uses pgx to authenticate one upstream connection per local session. Neither Docker nor a PostgreSQL client installation is required to run the packaged helper.

From the extracted bundle, as the same unprivileged Linux user that will run the app, create a new socket directory. Set the host to a DNS name or IPv4 address in the server certificate. Provision the server CA and password separately. The incidents app expects the role and database to both be `hum`.

```sh
umask 077
mkdir -m 700 pg-run
export HUM_NATIVE_PG_SOCKET="$(cd pg-run && pwd -P)/db.sock"
export HUM_PG_HOST=db.example.org HUM_PG_PORT=5432
export HUM_PG_USER=hum HUM_PG_DATABASE=hum
export HUM_PG_CA_FILE=/srv/hum/secrets/db-ca.pem
export HUM_PG_PASSWORD_FILE=/srv/hum/secrets/db-password
./hum-pg listen
```

`listen` stays in the foreground. It publishes the `0600` socket only after a verified login. In a second shell, from the same bundle, give Rattle **only the socket path**, not the upstream credentials:

```sh
unset HUM_NATIVE_SQLITE HUM_NATIVE_SQLITE_SOCKET HUM_NATIVE_PG_PORT HUM_NATIVE_PG_TUNNEL
export HUM_NATIVE_PG_SOCKET="$(cd pg-run && pwd -P)/db.sock"
cd incidents
app=.hum/bin/app/app
"$app" migrate --plan
"$app" migrate
"$app" migrate --check
"$app" serve 4317
```

- Use clean, absolute physical paths with no symlinks. `HUM_NATIVE_PG_SOCKET` here names a socket file (at most 107 bytes), **not** the Docker volume accepted by the project launcher. Its immediate parent must belong to the caller and have mode `0700`. The helper never replaces an existing entry. Every ancestor must be root- or caller-owned and not writable by others, apart from sticky directories such as `/tmp`. The app checks the socket again on reconnect. The same [worker, pool, reader and burst settings](native.html#readers) apply as for loopback TCP.
- The password file must be caller-owned, regular, single-link, `0400` or `0600`, and contain one nonempty line of at most 4,096 bytes (optional final LF). Do not pass passwords on the command line. The CA must be a regular file owned by root or the caller and not writable by group or others. For mutual TLS also set `HUM_PG_CLIENT_CERT_FILE` and `HUM_PG_CLIENT_KEY_FILE` together. The certificate follows the CA file rules; the key follows the password file permissions. Provide a matching PEM pair; the server must request the certificate. Restart the helper after updating credentials.
- Upstream sessions require TLS 1.2 or later, certificate and hostname verification against the supplied CA, and SCRAM-SHA-256 with channel binding. No plaintext or weaker authentication fallback is tried. Ambient `PG*` settings, service profiles and home-directory credentials are not used for authentication. The local Unix socket is not TLS: any process with access as this Unix user can use the configured database identity. Use a dedicated OS account and a least-privilege database role.
- Optionally set `HUM_PG_FALLBACK_HOST` to a distinct certificate hostname for another endpoint of the **same writable database**. It uses the same port, CA and credentials. Only failure to establish the initial DNS/TCP connection permits this alternate within the shared five-second connection budget. TLS, authentication, and mid-session failures never retry a statement or move an existing transaction. After losing a response, check database state before resubmitting a write. The helper admits up to eight concurrent local sessions.
- Stop the app first, then send the foreground helper Ctrl-C or `SIGTERM`. It unlinks its socket and allows up to five seconds for active sessions to finish. Do not move, replace or reuse the path until the old helper has exited. Use a different directory for overlapping deployments. A crash or `SIGKILL` can leave an inode; verify the old helper is stopped before removing a stale socket, or start with a new private directory. The argument-free container connector retains its separate, private-volume restart behavior.
