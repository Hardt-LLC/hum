# Linux CLI and browser sign-in

Run the On-call incident API or [Roster’s organization directory](roster.html) on a private Linux host. A Rattle app can serve PostgreSQL directly. Use the compiled CLI for SQLite, checked development builds and offline recovery. An optional loopback gateway handles browser sign-in and private files.

## Start the prebuilt service {#run}

On a trusted **x86-64-v3 Linux** machine, download the [Linux bundle](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.26/hum-linux-amd64.tar.gz) and [SHA256SUMS](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.26/SHA256SUMS) from [alpha.26](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.26). Use a new directory, a regular user and a local filesystem. Keep the applications, build cache and loopback network private. Rattle is experimental; do not expose this example to the Internet.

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

From the extracted `hum-linux-amd64` directory, keep `starters/` beside the CLI. Preview or create a project offline. To compile changes, install the [pinned Rattle compiler and Bazel](native.html#local-rattle) on Linux, including their build dependencies. Only run trusted projects.

```sh
./hum new --list
./hum new --native --oncall --dry-run desk
./hum new --native --oncall desk
cd desk
export HUM_LOCAL_RATTLE=/absolute/path/to/rattle
../hum check
../hum routes --json
```

`check` builds the project and runs the Hum library tests. `build` skips those tests. Both publish the executable only after a successful build with a nonempty Rattle verdict. Use the project launcher for model generation, managed packages, container builds and redistribution with updated notices.

## Rebuild on save {#dev}

Inside an editable project with the toolchain configured, run `../hum dev 4317`. For a SQL starter, first set its database and any required keys. The compiled CLI checks the project, watches `app`, `lib` and workspace inputs, and starts a checked revision on loopback. A newer edit cancels an outdated check. The running child uses the executable that passed, even if another terminal runs `build`.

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

No CLI, gateway or Go database process sits on this request path. The application parses options and owns HTTP, transactions and the wire connection. A memory-only app can use `serve` without a database setting. Native SQLite still needs the compiled supervisor and C engine. Rebuild older programs before using the new CLI. Keep the runtime licenses with any distributed executable.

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

`GET /livez` checks the gateway. `GET /readyz` requires the app to reject an anonymous probe with `401` and answer a keyed database check with `204`. An operator with `ops` can inspect `/_hum/edge/metrics` for the active port, requests, active and draining counts, backend failures, accepted switches and rejected switches. A metrics request itself counts as active.

For a rolling update, run two compatible On-call builds against the **same PostgreSQL database** and key file. Check the migration history first. Do not run two listeners on one SQLite directory. Start the next build on a new private loopback port and test it directly. In `secure/edge.json` change **only** `backendPort`, preserve its private mode, then send `SIGHUP` to the gateway process.

The gateway checks readiness and requires `/edge/identity` and `/edge/subject` to reject anonymous access and return the exact username and stable ID for each key. Both listeners must have the same rotation bindings. Rebuild older backends before upgrading the gateway. Review grants and schema compatibility separately. Failed validation leaves the original manual listener active. Existing requests finish there; wait for the new `backendPort` and `draining: 0` before stopping it. To switch back, restore the previous port and signal again. This changes routing, not database contents. Never reuse a port for an untrusted process.

For a custom app, use `Router::edge_probes` with a database check and `Native::edge_probes()` as in [On-call](https://github.com/Hardt-LLC/hum/blob/main/examples/oncall/src/main.rt). Add the `/edge/metrics` and optional `/edge/files` role policies separately. With rate limits enabled the four exact, bodyless machine-key GET probes share 480 requests per minute per process. Queries, upgrades, file and metrics policy checks do not get this allowance. The gateway accepts ordinary HTTP requests with explicit lengths up to 64 KiB. Use the [native listener](streams.html#native-relay) directly for WebSocket upgrades and long-lived streams.

## Fail over between listeners {#failover}

This switches application processes, not PostgreSQL primaries. Use one writable PostgreSQL database, the same key directory and compatible app builds. Give the database a unique marker, for example `ALTER DATABASE hum SET hum.deployment_id = 'incident-west';`, then restart both listeners to pick it up. A matching label is an operator assertion, not proof that two databases have identical contents. Never reuse a marker on an independent clone.

Keep `backendPort` as the preferred starting port. Add `"failover":{"standbyPort":4319,"deploymentId":"incident-west"}` to the private configuration. Run both listeners before starting the gateway. Both must pass full validation including `/edge/deployment`, which checks the marker, standby state and default read-only setting. SQLite cannot participate. Do not combine this mode with manual `SIGHUP` switches.

The monitor waits two seconds between samples. The first failed active sample stops new dispatches with `503`; a sample older than 12 seconds also blocks admission. Already admitted requests finish on their original listener. Three consecutive failures trigger a full standby check. Recovery also requires full validation. Full checks are spaced at least 30 seconds apart per listener after startup, so a rejected candidate can extend the outage. A successful switch does not automatically switch back when the old port returns.

`/readyz` uses the latest monitor result without issuing more backend probes; `/livez` stays independent. After recovery, inspect `failover.state`, `reason`, `activeProbeFailures`, `candidateRejections` and `lastActiveFailureReason` in the authenticated metrics. Metrics also fail closed while dispatch is blocked. Gateway sessions survive listener switches, not gateway restarts. The gateway never replays a write. Read the incident or audit history after a lost response before submitting again.
