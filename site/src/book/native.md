# Native HTTP listener

Serve HTML and JSON directly from Rattle, without Node.js. Try the [counter](#project), [task board](#board), [Dispatch on SQLite](#sqlite) or [live room](streams.html#native-relay).

## Run the prebuilt board {#prebuilt}

On **x86-64-v3 Linux**, download the [board binary and licenses](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/hum-board-linux-amd64.tar.gz) and [SHA256SUMS](https://github.com/Hardt-LLC/hum/releases/download/v0.1.0-alpha.32/SHA256SUMS) into an empty directory. As a regular user, verify before extracting:

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
  tar -xzf hum-board-linux-amd64.tar.gz &&
  HUM_NATIVE_WORKERS=2 ./app serve 4317
```

Add a task at `http://127.0.0.1:4317/`. Open `/api/tasks/3` for JSON or `/docs` for the API. Keep the licenses with `app`. The board allows anonymous loopback requests and loses changes on Ctrl+C. To keep data, use [private directories](platform.html#local-storage) or [SQLite](platform.html#run).

## Build a site without Node.js {#project}

Run `hum new score`, `cd score`, then `hum dev --offline`. Open `http://127.0.0.1:4317/` and click **Increment and show JSON**. The anonymous preview has no keys, uploads or storage. Writes require a matching `Origin`. Change ports with `hum dev --offline app 4318`.

For a [private inbox](triage.html#preview), use `hum new --triage inbox`, `cd inbox`, then `hum dev --offline`. Both previews interpret the checked starter, never an old `.hum/bin` build. For edits, [choose a compiler](#vm).

To build the [editable board](../hum-native-server.tar.gz) from a checkout, [prepare Docker](index.html#prerequisites):

```sh
./hum new --server ../board
cd ../board
./hum doctor
./hum dev
```

With the [installed CLI](deployment.html#install), use `hum new`. Enable [snapshots](#store) to keep tasks. Access is anonymous unless the app requires [machine keys](#keys).

Stop with Ctrl+C. In Docker, `./hum watch` rebuilds edits under `app` and `lib`, keeping the old app on failure. `./hum build` compiles only; `./hum serve` runs the last build. Both `dev` and `serve` accept a package and port, e.g. `./hum serve app 4319`.

```sh
./hum check
./hum test
./hum routes --json
./hum openapi > board.json
./hum pack
```

`check` builds the app and runs the library tests. `test` also probes for native support and runs any `tests/*.test.sh` scripts with Bash. `fmt` and `fmt --check` use Rattle’s formatter. Add `--ci` when creating the project to check it on pushes to `main`.

`routes` lists actual registrations, including `/app.css` and routes without API annotations. JSON rows have `method` and `path`, with captures such as `:id`. `openapi` exports the compiled contract with paths such as `/api/tasks/{id}`. It requires `app.openapi(...)`. Neither command opens a listener, loads keys, invokes request handlers or migrates the database. Put side effects after `Native::from_args()` and keep route registration free of I/O.

**Choose a starter.** Start with `hum new NAME` for the [counter](../hum-native.tar.gz) or add one option before `NAME`. If you download a separate archive, [verify it before unpacking](deployment.html#verify).

- `--server` — [task board](../hum-native-server.tar.gz), HTML, forms and OpenAPI.
- `--api` — [versioned records](../hum-native-api.tar.gz), a SQL JSON API.
- `--sql` — [Dispatch](../hum-native-sql.tar.gz), a shift handoff board.
- `--jobs` — [reports](../hum-native-jobs.tar.gz), a [SQL queue and scheduler](jobs.html#native).
- `--oncall` — [incident desk](../hum-native-oncall.tar.gz), a shared [queue, timeline and API](gin.html#native).
- `--roster` — [organization directory](../hum-native-roster.tar.gz) with [membership reviews and an audit log](roster.html#start).
- `--fieldnotes` — [journal starter](../hum-native-fieldnotes.tar.gz) for [private drafts and published posts](fieldnotes.html#native).
- `--triage` — [private inbox](../hum-native-triage.tar.gz) with a disposable sign-up preview or [persistent keys and workspace isolation](triage.html#native).
- `--relay` — [Relay starter](../hum-native-relay.tar.gz), a [live room with WebSocket and SSE subscriptions](streams.html#native-relay).

For persistent SQL projects, choose [SQLite](#sqlite) or [PostgreSQL](#postgres) before `dev` or `serve`. `--postgres` is only for the `--hosted` adapter. Use `./hum package` to manage native Rattle libraries without npm. For invitation signup, OpenID Connect and private files, see the [native browser gateway](platform.html#invite). Live visits and browser export use the hosted toolchain.

## Edit without Docker {#vm}

Run `hum dev` in an unconfigured native counter or Triage inbox. It picks the first installed compiler below, as do `hum watch` and `hum preview --check`. An explicit flag wins. A failed check stops the build, never switches compilers or starts Docker.

Without a compiler, `hum dev` runs the unchanged starter or suggests an install command for edits. Only `install` downloads tools. Allow 5 GiB and run as a regular user.

**Apple Silicon, Mac app (experimental).** Build and run the app natively without Rosetta, a VM or Xcode. The download is about 830 MB, or 80 MB if you already installed this version’s `--mac`.

```sh
hum toolchain install --mac-native
hum dev
```

`hum dev --mac-native` runs the app in the macOS sandbox. `hum build --mac-native` saves `.hum/bin/app/app-macos-arm64` separately from Linux builds. **Running the file directly is not sandboxed.** Only for a trusted counter, use `.hum/bin/app/app-macos-arm64 --hum-local 4317`. For inbox sign-in and storage, use `dev`.

**Apple Silicon, Linux app (experimental).** Use `--mac` in place of `--mac-native` for Linux x86-64 output, also without a VM or Rosetta (about 750 MB). Both Mac modes use an [unofficial Rattle compiler port](https://github.com/roscopeco/rattle/tree/5a4ea32c0131410eeeecd852e735c43165920990/port-macos). Rattle checks the same program in both modes, but its proofs do not cover the ARM64 translation or Mac runtime. The compiler itself is not formally verified.

**Upgrading Hum?** If `hum doctor --json` reports `compiler_missing` after a CLI update, rerun `hum toolchain install` with your previous Mac flag. The new compiler and its proofs download together. Hum keeps a verified ARM64 backend if it already matches.

**Local VM.** Allow 10 GiB of RAM for the VM. The download is about 850 MB.

- **Mac:** use macOS 15+ with virtualization and, on Apple Silicon, Rosetta for Linux. Hum downloads signed vfkit, not Rosetta. Intel Macs need AVX2.
- **Linux:** requires `/usr/bin/qemu-system-x86_64`. Emulation is slower, particularly on ARM. On x86-64, prefer the [Linux sandbox](#local-rattle).

```sh
hum toolchain install --vm
hum dev
```

**Save to reload.** Leave `hum dev` running. Edit `app/src/main.rt`, another module under `app/src`, or the inbox’s `app/app.css` or `app/preview.json`. Hum checks the latest save and refreshes HTML pages at the same address. Without JavaScript, refresh manually.

Each rebuild **clears preview accounts and data** and blocks the old app until checks pass. On failure, fix the error shown in the terminal and save again. If the first build failed, rerun the command. Stop with Ctrl+C.

For inbox checks alone, run `hum preview --check`. To verify a kit or save an executable, pass its flag explicitly to `hum doctor` or `hum build`. Linux targets interpret the build in preview and save it as `.hum/bin/app/app` on `build`.

Hum keeps up to two checked builds per starter and target, so undoing an edit can skip compilation. It rechecks your files and compiler kit every time. Editing only `app/preview.json` reruns access and privacy checks without recompiling.

Both Mac modes check changed tests before reusing an executable. For changed programs, `--mac-native` prepares ARM64 objects while Rattle finishes checking. It can reuse unchanged objects, but only links an executable and saves new objects after approval.

On Mac, Hum also saves small pieces of successful application proofs. Hum authenticates each piece, then Rattle checks whether its inputs and dependencies still match. A missing or damaged piece is rebuilt. Preview access and privacy checks always run again.

Add `--fresh` to skip all build cache reads and writes, for example `hum preview --mac-native --check --fresh`. Delete `~/.local/share/hum/checked-builds` to clear saved builds, proofs and ARM64 objects.

The compiler has no network or home directory access. None of these modes switches to Docker on failure. Keep secrets out of source. Use regular builds for packages, custom build rules, library changes, persistent services and full tests.

## Build with a local Linux compiler {#local-rattle}

On **x86-64 Linux**, check the [sandbox prerequisites](index.html#prerequisites) and run `hum toolchain install` for isolated offline builds. Choose Docker explicitly with `HUM_BUILD_MODE=docker`.

For a manual build, use a trusted checkout and cache: the build rules run as your user. Bootstrap the [pinned Rattle revision](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56), run `bootstrap/pack-checked.sh` from `rattle/` and extract `build/checked.tar.gz` into `build/`. Run `bootstrap/notices.sh` for the licenses. If Cargo rejects `serde_core`, apply [the notices patch](https://github.com/Hardt-LLC/hum/blob/main/deploy/rattle/notices.patch) with `patch -p1` from the repository root and retry.

With `bazel` and `timeout` on `PATH`, point the project at the directory **containing** `build/`:

```sh
export HUM_LOCAL_RATTLE=/absolute/path/to/rattle
./hum doctor
./hum build
./hum serve app 4317
```

For repeated builds in this workspace, `export HUM_BAZEL_SERVER=1` before `./hum watch` or `./hum check`. With `HUM_LOCAL_RATTLE` set, the project launcher and Linux CLI reuse Bazel’s analysis between commands. Rattle still checks changed inputs. A new Bazel server can outlive the watcher by up to 60 idle seconds; run `bazel shutdown` in the project to stop it now. Unset `HUM_BAZEL_SERVER` to return to batch mode. The default Docker launcher always runs in batch mode.

`./hum serve app 4317` serves on loopback without a container. With `HUM_LOCAL_RATTLE` set, you can also use a private [account file](#accounts) and a local PostgreSQL server. For a generated SQL project, point `HUM_NATIVE_PG_PORT` at a trusted PostgreSQL instance bound to `127.0.0.1` and configured for the app’s database and role (both `hum` by default). Only use a disposable instance or a tightly isolated host: this connection does not negotiate passwords or TLS. Never enable trust for arbitrary local users.

```sh
export HUM_NATIVE_PG_PORT=5432
./hum build
./hum migrate --status
./hum migrate
./hum serve
```

The local port cannot be combined with a socket volume, container endpoint or directory mounts. Without the CLI, the equivalent executable flags are `--hum-migrate check --postgres-tcp 127.0.0.1:5432` and `--hum-local 4317 2 --keys-file /absolute/path/keys --postgres-tcp 127.0.0.1:5432`. The SQLite companion, launcher-managed directories, container networking and image releases still use Docker. See [running the packaged board](#pack).

## Generate a native resource API {#resource}

From a checkout (or use an installed `hum`), generate a project with one collection and a revision-checked JSON API. `--dry-run` previews the files and routes without creating them:

```sh
./hum generate resource tickets title:text priority:integer active:bool --dry-run
./hum generate resource tickets title:text priority:integer active:bool
cd tickets
mkdir -m 700 "$HOME/hum-tickets-db"
HUM_NATIVE_SQLITE="$HOME/hum-tickets-db" ./hum dev
```

Open `/docs`, or send `curl --json '{"title":"Replace the label","priority":2,"active":true}' http://127.0.0.1:4317/tickets`. The `201` reply gives you the ID and revision. Read the row at `/tickets/:id`. To replace it, `PUT` every field and the revision you read; to delete it, `DELETE` with a JSON object containing only that revision. Read again after a `409`. Edit `app/src/custom_api.rt` for additional routes. The resource command accepts one resource with 1–12 `text`, `integer` or `bool` fields; `--ci` adds a workflow.

## Generate related models and a dashboard {#models}

Declare parents before children. The model planner compiles with Rattle on first use, including for a preview. It receives the declarations on standard input, not a database connection. Bash and awk render the app. From a directory outside the framework checkout, using the installed CLI:

```sh
cat > models.json <<'JSON'
{"models":[
  {"name":"projects","fields":["title:text"]},
  {"name":"tasks","fields":["project:ref:projects","title:text","done:bool"]}
]}
JSON
hum generate models tracker models.json --admin --ci
cd tracker
private=$(mktemp -d)
export HUM_NATIVE_KEYS="$private/keys" HUM_NATIVE_SESSION_TTL=300 HUM_NATIVE_LOGIN=1
export HUM_NATIVE_SQLITE="$(mktemp -d)"
./hum account add editor "$HUM_NATIVE_KEYS" --roles admin
./hum build
./hum migrate
./hum serve
```

Run the account command in a private terminal; it prints a live key once. [Sign in](#login) and create a project, then a task with its project ID. Open a record to change or delete it. The dashboard and API share revision checks, validation and foreign keys. A stale edit, missing parent or deletion of a referenced project returns `409`. The server renders all forms and links without a client script. If an API value contains control characters that a browser form cannot submit unchanged, the editor shows that field as a quoted JSON string. Keep the quotes and escapes when saving.

`--admin` requires keys at startup and the `admin` role on the dashboard, API, custom routes and API reference. Without `--admin` the generator creates only the API, with anonymous access unless you set `HUM_NATIVE_KEYS`. Use `GET /tasks?project=1` to filter, `GET /tasks/_join/project?project=1&size=2` for nested `item` and `parent` records in one SQL query, and `after` with the returned `next_after` to continue. Use `/docs` for the generated contract, including page-size bounds.

From the project’s parent directory, create `next.json` with both models in their original order. Replace the task declaration with this object:

```json
{"name":"tasks","fields":["project:ref:projects","title:text","done:bool","priority:integer","summary:text"],"defaults":{"priority":0,"summary":"Untitled"},"backfill":{"summary":"title"},"indexes":[["project","done"]]}
```

```sh
hum generate models tracker next.json --update --plan-json
hum generate models tracker next.json --update --apply
cd tracker
./hum build
./hum migrate --status
./hum migrate
./hum migrate --check
```

A preview does not edit source. Add `--check` to exit with `2` for pending changes. `--apply` replaces only `app/src/models.rt` after reproducing the previous module from its declaration history. Keep custom routes in `app/src/custom_api.rt`. Manual changes to the generated module stop an update. Review the diff, back up data and stop the listener before migrating. A default supplies an existing row’s value; a backfill then copies from a previously declared field of the same type. API writes still require all fields.

Append models, scalar fields with typed defaults, and indexes only. References belong on new tables. Keep previous defaults, backfills and indexes in place. Limits: 32 KiB per declaration, 1–8 models, 1–12 fields per model, eight additional indexes per model with 1–3 columns each, and the [native migration limits](#migrations). Choose the hosted generator if you need its richer search, bulk actions or per-model administration settings.

## Start the counter {#start}

To run the TCP listener rather than the preview, use a checkout with the [Docker prerequisites](index.html#prerequisites). Use Engine 28+ to avoid [exposing loopback ports](https://docs.docker.com/engine/network/port-publishing/) to nearby machines. In a generated starter, replace `examples/native` with `app`.

```
./hum build examples/native
./hum native examples/native 4317
```

Open `http://127.0.0.1:4317/`. Follow **Read count as JSON**, or in another terminal:

```
base=http://127.0.0.1:4317
curl "$base/api/count"
curl -X POST "$base/api/count"
curl "$base/api/count"
```

On a fresh process the response bodies are `0`, `1`, and `1`: JSON numbers, not strings or objects. All clients share the same in-memory counter. Stop the listener with Ctrl-C; restarting resets it. To use a different host port, change the last argument to `./hum native` and use that port in the URL.

## Run a single executable on Linux {#pack}

In the native board project, `./hum pack` tests the library, checks the verdict and probes the executable. Transfer `.hum/dist/app-linux-amd64.tar.gz` to a trusted **x86-64-v3 Linux** machine. Extract it in a fresh directory as an unprivileged user and keep the notices with the binary:

```sh
tar -xzf app-linux-amd64.tar.gz
./app --hum-routes
./app --hum-local 4317 2
```

`--hum-local PORT [WORKERS]` binds **only `127.0.0.1`**. Choose a port from 1 to 65535 and one to eight workers (default one). The example needs no Docker daemon, Node, shell wrapper or compiler to serve requests. The process reads arguments, not `HUM_NATIVE_*` variables. For example, `./app --hum-local 4317 2 --keys` requires `/run/secrets/hum_native_keys`; `--store` uses `/state` for snapshot-capable apps. Provision private directories and permissions yourself. Never substitute `--hum-native` for `--hum-local` on a host: that container entry point binds every interface. This is a Linux binary, not a macOS, Windows or Arm build.

## Package the listener without a host runtime {#image}

For a machine that should not need Node or the compiler image, build on a trusted machine and transfer just the resulting `linux/amd64` image. From a checkout:

```sh
./hum release --native examples/native hum-counter:native
```

In a generated native starter use `./hum release --native app hum-counter:native`. The command runs the library tests, checks the compiler verdict and probes the executable for `Native::from_args()` support. It builds from `scratch` with only the application and license notices. There is no shell, npm, Node host, toolchain, data or key file in the image. Use it for native HTTP only, **not** with the hosted Compose stack or `./hum deploy`.

Create the private machine [key file](#keys) below. With `keys` set to its absolute path, run on a trusted Docker Engine 28+ host:

```sh
uid="$(id -u):$(id -g)"
if docker info --format '{{json .SecurityOptions}}' | grep -q name=rootless; then uid=0:0; fi
docker run --rm --init --read-only --cap-drop ALL --security-opt no-new-privileges \
  --platform linux/amd64 --user "$uid" -p 127.0.0.1:4317:4318 \
  --mount "type=bind,src=$keys,dst=/run/secrets/hum_native_keys,readonly" \
  hum-counter:native
```

The default command runs one worker with `--keys` and refuses to start without a valid file. Arguments after the image name **replace** that default: keep `--keys` when changing worker count or adding options, for example `4 --keys --sessions 120 --rate-limit 60`. The image entry point supplies `--hum-native`. The executable reads arguments, not the `HUM_NATIVE_*` variables used by the project launcher. You are responsible for private mount permissions and network isolation. Keep the [listener restrictions](#boundary) in place.

## Require a machine bearer key {#keys}

By default, anyone who can reach this listener can call its routes. Set `HUM_NATIVE_KEYS` to require a bearer credential on **every application request**, including HTML, `/app.css`, `HEAD`, `OPTIONS` and requests on an already authenticated connection. This works with any worker count, in memory, with snapshots, or with SQL. Keys alone do not enable sessions. For trusted machine clients you can also [issue short-lived handles](#native-sessions) or [limit requests per key](#native-quota). [Browser login](#login) is a separate opt-in that accepts a session cookie instead of a bearer token. None of these settings adds incoming TLS or a proxy. Keep the port on loopback.

Build the counter as above and create a fresh private directory outside your project and snapshot store. This example creates a key without printing it or putting it in a command argument or environment variable:

```
private=$(mktemp -d)
keys="$private/native.keys"
(umask 077; { printf 'buildbot operator '; openssl rand -hex 32; } > "$keys")
printf 'Key file: %s\n' "$keys"
HUM_NATIVE_KEYS="$keys" ./hum native examples/native 4317
```

In a second terminal, use the printed **file path**. The first call returns `401 Unauthorized`. The second sends the header through a pipe rather than the process list or shell history:

```
keys=/absolute/path/to/native.keys
base=http://127.0.0.1:4317
curl -i "$base/api/access/buildbot"
awk '$1 == "buildbot" { print "Authorization: Bearer " $3; exit }' "$keys" |
  curl -fsS -H @- "$base/api/access/buildbot"
```

The counter’s `/api/access/:owner` guard allows the named owner or a key with the `operator` role. The reply here is `{"user":"buildbot","session":false}`. A valid key without authority gets `403` on that route. A valid key by itself is **not** a per-resource permission check: use `req.user()`, `req.has_role(...)` or `req.can_manage(stored_owner, role)` in your guards. In bearer-only mode, a cookie, forwarded identity header, form field or query parameter cannot supply a principal. Missing, unknown or ambiguous bearer credentials get a closing `401` with a Bearer challenge, not a login page.

Try the same header with `GET /api/limits` three times in a single minute-long window. The `operator` policy and [rate limiter](http.html#service-layers) run even when the answer comes from cache. The first two responses show the numeric bounds, the third is `429`. Native workers share one allowance per user. Another key for the same user without the role still gets `403`. The counter value itself is never cached.

**File format:** one to 64 lines of `USER ROLES KEY`, exactly one ASCII space between fields, each line ending with LF. No blank lines, comments, extra columns or CRLF. A user ID is 1–128 ASCII letters, digits or `_.@+-`. Use `-` for no roles; otherwise list up to 16 distinct comma-separated roles. Each role is 1–48 ASCII letters, digits, `_` or `-`; the single dash is reserved. Each key is exactly 64 lowercase hex digits from 32 random bytes and must be unique in the file. Each line maps only that key. Never substitute a password or paste a digest from a hosted `HUM_KEYS` file: this is a separate format containing **live credentials**, not digests. `./hum key` is for the hosted server only.

Use an absolute path to a regular file owned by the launching user, mode `0400` or `0600`, at most 16,384 bytes. Hum rejects symbolic links, additional hard links and macOS ACLs. Rebuild older applications before enabling this setting. The launcher first runs the executable with `--hum-probe-native-keys` without mounting credentials or storage. Call `Native::from_args()` before opening resources or performing startup writes: it answers the probe and exits. A missing or incompatible answer stops the launch. The launcher mounts it read-only at `/run/secrets/hum_native_keys` under the same UID policy as a native snapshot. Do not share the mapping with clients; give each client only its own key through a private channel. Protect logs, shell tracing and backups. The process reads the file once before opening storage or binding the port; invalid configuration stops startup. To revoke or rotate a key, replace the file and restart Hum. Restarting alone does not revoke a key.

## Manage native accounts {#accounts}

The exact role `machine-only` reserves a raw API key for noninteractive use. It cannot issue bearer sessions, sign in through the native login form or be a browser gateway principal. Rebuild the app and gateway together before using it. **The role does not scope your application routes automatically.** Check membership and permitted operations inside the application, as in [Roster](roster.html#isolation). Other roles on that key still apply.

Run these commands inside a generated app. On Linux you can replace `./hum` with [the Rattle executable](platform.html#app-accounts) to manage accounts without a launcher. Use a private `0700` directory owned by your user on one machine. Keep credentials outside the source tree. Only `add` and `rotate` print a key. Send their output to the intended client through a private channel.

```sh
private=$(mktemp -d)
export HUM_NATIVE_KEYS="$private/keys"
./hum account add editor "$HUM_NATIVE_KEYS" --roles admin
./hum account add buildbot "$HUM_NATIVE_KEYS" --roles operator
./hum account list "$HUM_NATIVE_KEYS"
./hum account roles buildbot "$HUM_NATIVE_KEYS" --roles reader
./hum account rotate buildbot "$HUM_NATIVE_KEYS"
./hum account remove buildbot "$HUM_NATIVE_KEYS"
```

Stop the listener and gateway before editing accounts. `roles` changes every key for that user; use `--roles -` for no grants. `id` and `rotate` require exactly one key for the user. Rotation preserves the role list unless overridden. It also preserves the subject returned by `req.subject()` through a private `.owner` file next to the key file. Keep the complete directory together when backing it up. Recreating a username gives it a different ID. You cannot remove the final account.

`./hum account id buildbot "$HUM_NATIVE_KEYS"` prints a 64-digit hexadecimal ID, not a sign-in key. Roster adds `acct_` when displaying a shareable ID. Both the compiled CLI and this project launcher understand the bindings; the Bash launcher needs `sha256sum` or `shasum` for IDs and rotation. For a custom container, mount the active `.owner` files beside `/run/secrets/hum_native_keys` with the same filename prefix as the mounted key file. The project launcher does this automatically.

## Issue and revoke a native session {#native-sessions}

Keep the long-lived machine key with the issuer. To give a trusted client shorter access, start the counter with a fixed lifetime in seconds:

```sh
HUM_NATIVE_KEYS="$keys" HUM_NATIVE_SESSION_TTL=120 ./hum native examples/native 4317
```

Send a **bodyless** `POST /_hum/native/session` with the machine key. `201 Created` returns JSON with `token` and `expires_in` (seconds). Supply the token in `Authorization: Bearer …` on every subsequent request. This example uses `jq`, the private key file from the example above and a private temporary directory; it doesn't print either credential or pass it in a command argument. Run it with shell tracing off.

```sh
base=http://127.0.0.1:4317
client=$(mktemp -d)
(
  set -e -o pipefail
  umask 077
  awk '$1 == "buildbot" {print "Authorization: Bearer " $3; exit}' "$keys" |
    curl -fsS -H @- -X POST "$base/_hum/native/session" |
    jq -er '"Authorization: Bearer " + .token' > "$client/header"
  curl -fsS -H @"$client/header" "$base/api/session"
  curl -fsS -H @"$client/header" -X DELETE "$base/_hum/native/session"
  curl -sS -o /dev/null -w '%{http_code}\n' -H @"$client/header" "$base/api/session"
)
rm -f "$client/header" && rmdir "$client"
```

The first GET returns `"buildbot"`; `DELETE` returns `204`, and the final GET returns `401`. The handle inherits **only** its issuing key’s user and roles. It passes `Policy::Session` and `req.has_session()`; a machine key alone does not. A handle cannot issue or renew handles. Deleting a handle revokes only the one presented, never another session or the machine key. POST and DELETE accept no query or body. Bearer issuance does not set a cookie. Use `req.has_browser_session()` to show a hosted sign-out form only for a browser session. Reserve the literal `/_hum/native/session` path for the listener when enabling sessions.

To retire **every handle issued by one key**, send a bodyless `DELETE /_hum/native/sessions` with that machine key, not a handle. The plural path is also reserved when sessions are enabled. The listener returns `204` even when there was nothing to revoke. Other keys keep their sessions, even for the same user. Neither operation resets the quota or disables the issuing key. If the key itself escaped, replace it and restart.

`HUM_NATIVE_SESSION_TTL` accepts `1`–`3600` seconds (decimal, no leading zero). Expiry is measured from issue with a monotonic clock; use does not extend it. Linux `getrandom` supplies 32 random bytes per handle. A short or failed entropy read returns `503` rather than minting a weaker token. There are at most eight live handles per key (`429` when full) and 128 per listener (`503` when full); failed issuance does not evict live handles. Revocation and expiry prevent future admissions across all workers, including on open connections. They do not undo work already admitted. By default, restarting clears every handle. Opt in to a separate [session directory](#durable) to retain them. Like the machine key, a stolen handle authorizes its holder until it expires or is revoked. Protect it in transit, in client storage and in logs.

## Keep sessions across restarts {#durable}

Set `HUM_NATIVE_SESSION_DIR` to its own empty private `0700` directory in addition to the key file and session TTL. Reuse that directory on each launch. One listener locks the directory. A private `sessions.v1` file stores fingerprints and expiry data, not raw keys, handles or cookies. Restart preserves live sessions for unchanged mappings, even when key order changes. A changed user, role list or key invalidates that mapping’s sessions when loaded. Sign-out and explicit revocation persist before acknowledgement.

Restart alone is **not revocation** in this mode. Delete a handle, revoke all sessions of its issuer or rotate the key and restart. Keep the clock accurate across downtime. Damaged state stops startup; a failed save blocks authenticated access until restart. A checksum detects damage, not a malicious restore of old files. Do not copy live files, share the directory across listeners or restore stale backups.

## Sign in from a local browser {#login}

Use this only on a trusted machine where no untrusted service runs on the same hostname, **even on another port**. Browsers scope cookies to hosts, not ports. A port-specific cookie name prevents accidental collisions; it does not stop another service on that host from receiving the credential.

```sh
HUM_NATIVE_KEYS="$keys" HUM_NATIVE_SESSION_TTL=300 HUM_NATIVE_LOGIN=1 ./hum native examples/native 4317
```

Open `http://127.0.0.1:4317/_hum/native/login`. Enter **your own native key**, not the key file, and choose **Sign in**. The plain HTML form works with JavaScript disabled. Successful login redirects to `/` and sets `hum_native_session_4317`, a host-only, `HttpOnly`, `SameSite=Strict` cookie with `Path=/` and the configured lifetime. It contains a session handle, not the key. Cookies and bearer tokens are not interchangeable; do not send both. Login and cookie-authenticated writes require an `Origin` exactly matching the HTTP scheme, host and port. Keep using the same URL; `localhost` and `127.0.0.1` are different hosts.

Choose **Sign out** to POST `/_hum/native/logout`, revoke that session and clear the cookie. For your own app, show that POST form only when `req.has_native_browser_session()` is true. Browser sessions inherit the issuing key’s user and roles, share its session limits and quota, expire without renewal and disappear on restart unless you [persist sessions](#durable). Revoking all sessions for a key also signs out its browsers. This is not hosted signup, password recovery, single sign-on or incoming TLS.

## Limit requests per machine key {#native-quota}

`HUM_NATIVE_RATE_LIMIT=60` permits up to 60 authenticated requests per key in each fixed 60-second window. The setting accepts integers `1`–`10000` (no leading zero) and requires `HUM_NATIVE_KEYS`, **not** sessions. The bearer key and all its handles share one allowance across connections and workers. Two different keys keep separate allowances even when mapped to the same user. Ordinary reads, writes, static routes, session issuance and rejected session operations spend quota. A valid handle can still revoke itself after exhaustion, and a machine key can still retire all its own handles. A denied request returns `429` without entering an application handler, acquiring a SQL lease or mutating a snapshot. Windows start with the listener, not at wall-clock minute boundaries; counts restart with the process. This is not an IP limiter, a cap on unauthenticated connections or a distributed quota.

Both options are off by default. Either one selects the `--hum-probe-native-auth` capability check (`hum-native-auth-v1`) before the launcher exposes the keyed port. The order for a custom launcher is `--hum-native WORKERS --keys [--sessions TTL [--login]] [--rate-limit COUNT]` followed by any storage arguments. Unknown, repeated or out-of-order options are rejected, not ignored.

## Run the task board {#board}

Use a different port so the counter can keep running. Build once, then launch four workers sharing one board:

```
./hum build examples/server
HUM_NATIVE_WORKERS=4 ./hum native examples/server 4318
```

In a generated `--server` starter, use `app` instead of `examples/server`. Open `http://127.0.0.1:4318/`. The native server delivers the HTML form and its `/app.css` stylesheet. Follow **API reference** for `/docs`, or fetch `/openapi.json` for the machine-readable operations. By default restarting restores the two example tasks. Opt into a [persistent snapshot](#store) to retain changes. The [hosted task board](http.html#start) uses SQLite and does not share data with the native process.

On a fresh board, add a task with the form, then complete it with JSON. Create a second task through the API and complete it through the form endpoint:

```
base=http://127.0.0.1:4318
curl -i --data-urlencode 'title=Check the links' "$base/tasks"
curl -i -X PATCH --json '{"done":true}' "$base/api/tasks/3"
curl -i --json '{"title":"Check the stylesheet"}' "$base/api/tasks"
curl -i -d 'done=true' "$base/tasks/4"
curl "$base/api/tasks?state=done"
```

The form submissions return `303 See Other` with `Location: /`; the API update returns `200` and creation returns `201`. Reload the page to see both tasks crossed out. An empty title is a `422` validation error and does not add a task. `curl -I "$base/app.css"` reports the stylesheet’s type and byte length without sending the bytes; a normal GET returns the compiled CSS.

## Keep a native snapshot {#store}

After building `examples/server`, create a private, empty directory on a local filesystem. Pass the same absolute path on every start. Do not point it at a project, an upload directory or a hosted SQLite database.

```
mkdir -m 700 "$HOME/hum-board"
HUM_NATIVE_STORE="$HOME/hum-board" HUM_NATIVE_WORKERS=4 ./hum native examples/server 4318
```

Add a task, stop the listener and repeat the second command. The task remains. The launcher mounts the resolved directory at `/state` under the caller’s user and group IDs. On rootless Docker it uses container ID zero, which maps to the daemon’s unprivileged host account. The rest of the container stays read-only. The Rattle program itself checks the snapshot, holds the exclusive lock and replaces `snapshot.json` before acknowledging a successful change. No Node process or SQL driver is involved.

Use a local filesystem with file locking, atomic rename and file and directory sync. Stop the server before [backing up or restoring a standalone snapshot](state.html#native-recovery). Never edit the live file, remove a lock or share it across machines. A second owner or an invalid snapshot prevents startup rather than discarding the data. A missing HTTP response does not establish whether a change reached disk. This mode adds storage, **not** authentication or TLS.

## Store private binary objects {#objects}

The counter has two routes that require the `operator` role. Use a dedicated external volume or directory owned by the launcher user with mode `0700`, separate from all other stores. For example, from the framework checkout:

```sh
export HUM_NATIVE_UPLOAD_DIR="$(mktemp -d)"
export HUM_NATIVE_KEYS="$(mktemp -d)/keys"
./hum account add client "$HUM_NATIVE_KEYS" --roles operator > /dev/null
./hum native examples/native 4317
```

In a second terminal with the same key file path, upload raw bytes and copy the returned `id` into the download path:

```sh
auth() { awk '$1 == "client" {print "Authorization: Bearer " $3}' "$HUM_NATIVE_KEYS"; }
auth | curl -fsS -H @- -H 'Content-Type: application/octet-stream' --data-binary @sample.bin http://127.0.0.1:4317/api/files
auth | curl -fsS -H @- http://127.0.0.1:4317/api/files/OBJECT_ID -o restored.bin
```

`POST /api/files` accepts 0–65,536 bytes and returns `201` with the random ID and size. `GET /api/files/:id` returns an attachment; `HEAD` returns the length without a body. No client path or filename selects a file. The volume holds at most 1,024 objects, including empty uploads (`507` when full). Use a private filesystem that supports exclusive locks, hard links and file and directory sync. The listener rejects foreign files and incomplete staging files on startup.

A saved file is durable before a SQL or snapshot commit. A confirmed rejection removes the object. A crash or missing commit reply can leave an orphan: stop the listener and reconcile file IDs with application records before removing anything. A cleanup failure disables the volume until restart. Native multipart uploads must fit within 65,536 bytes including form overhead. For shared S3 storage or larger uploads use the [hosted file service](files.html).

## Store SQL data in SQLite {#sqlite}

Use a native SQL starter (`--sql`, `--api`, `--jobs`, `--fieldnotes`, `--triage`, `--oncall`, `--roster` or a [generated resource](#resource)). For a container-free alternative, use the [compiled Linux CLI](platform.html#run). The Docker launcher runs the Rattle app with a separate compiled SQLite companion. They communicate over a private Unix socket; neither process uses Node. This is **not** SQLite embedded in the application executable. The standalone `pack` archive and scratch application image do not include the companion.

```sh
./hum new --sql ../shift
cd ../shift
mkdir -m 700 "$HOME/hum-shift-db"
export HUM_NATIVE_SQLITE="$HOME/hum-shift-db"
./hum build
./hum migrate --manifest
./hum migrate --status
./hum migrate
./hum migrate --check
./hum serve
```

Open `http://127.0.0.1:4317/` and add a handoff. Restart with the same directory to see it again. `HUM_NATIVE_SQLITE` is the **absolute path of a caller-owned, writable `0700` directory**, not a database filename or Docker volume name. Start with an empty directory on a local filesystem. The launcher mounts the whole directory at `/state`; the companion opens `app.sqlite` there. Keep keys outside it. Do not combine this setting with `HUM_DATABASE`, a snapshot store or PostgreSQL. Stop the app before backing up or restoring the directory.

SQLite serializes request transactions through one database lane. If a deferred foreign-key constraint rejects `COMMIT` and the companion confirms rollback, Hum returns `409` and the connection can serve another request. Do not treat every database error as a conflict. A lost connection or missing commit reply is **not** a confirmed rollback. Hum does not retry that write. Read the stored state before submitting anything again.

## Inspect and apply native migrations {#migrations}

`./hum migrate --plan` checks the database history and prints JSON with `applied` (a count) and `pending` (ordered ID and SQL pairs). It does not create a missing database or execute pending SQL. An empty `pending` list means this build has nothing to apply. Use [the compiled CLI](platform.html#backup) to rehearse SQLite recovery in an empty directory.

Build the target SQL app first. `./hum migrate --manifest` prints its compiled migration list as JSON without connecting to a database. With the intended SQLite directory or PostgreSQL endpoint configured, `--status` reports applied and pending IDs without applying them. `--check` also exits with status `2` if any are pending. Plain `./hum migrate` applies pending steps. These commands do not open HTTP or require a login key; SQL startup also checks and applies pending migrations before listening.

From a framework checkout, include `--native` and the package, for example `./hum migrate --native examples/dispatch --status`. In a generated native project `app` and native mode are implicit. To upgrade, stop the old writers, back up the database, inspect the new manifest and status, apply, then check for zero pending steps. Stop on a history mismatch; do not edit the ledger or point the new app at an unrelated database.

**Upgrading an alpha.22 native SQL starter.** Keep the original project and database. Generate a fresh native starter in a different directory to get the matching CLI, `lib` and `deploy/sqlite` sources; bring over your application routes and its complete migration history. Use `native.serve_sql(app, "hum", "hum", MIGRATIONS)` to support either native database. Rebuild before inspecting the manifest. To keep existing PostgreSQL records, use the original PostgreSQL endpoint. Selecting a new SQLite directory creates a separate database; migrations create schema, not a copy of your PostgreSQL rows.

## Connect to local PostgreSQL {#postgres}

Run the [records API](sql.html#records) or [Dispatch](dispatch-app.html) against a local database without a Node server, SQL helper process or npm driver. The Rattle binary speaks PostgreSQL’s extended query protocol over a Unix socket or [explicit loopback TCP](#postgres-tcp). For a remote database with password authentication and certificate verification, use the [native TLS connector](postgres.html#native-tls). For native jobs, see [the report queue](jobs.html#native); for native sign-in and private files, see [the gateway](platform.html#invite).

This example creates a disposable PostgreSQL 17 cluster with **no network**. Only the server and Hum should mount its private socket volume. The image permits trusted local connections, so access to that volume can grant database administrator access, even from a read-only mount. Never use it for a shared or production cluster.

```
./hum build examples/api
socket=$(docker volume create)
pg=$(docker run -d --network none -v "$socket:/var/run/postgresql" \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 32)" postgres:17-alpine -c listen_addresses=)
docker exec "$pg" timeout 30 sh -c 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q; do sleep 1; done'
docker exec "$pg" psql -v ON_ERROR_STOP=1 -U postgres \
  -c 'CREATE ROLE hum LOGIN' -c 'CREATE DATABASE hum OWNER hum'
HUM_NATIVE_PG_SOCKET="$socket" HUM_NATIVE_WORKERS=2 ./hum native examples/api 4317
```

Try the [record edits](sql.html#records) from another terminal. Stop Hum with Ctrl-C and run the last line again: the saved record remains. In a generated `--api` project replace `examples/api` with `app` throughout. For a shift board, use `examples/dispatch` or a `--sql` project with a **different fresh cluster**, then visit `http://127.0.0.1:4317/`. To authenticate calls to either API, configure [machine keys](#keys) separately from the database credentials.

When finished, stop Hum and remove **only this disposable example** in the original shell. This deletes its database:

```
docker rm -fv "$pg" && docker volume rm "$socket"
```

To opt an existing SQL router into both transports, import `hum::Native`, register GET handlers with `read` or `try_read` and select the entry point:

```rt
match Native::from_args()? {
    Some(native) => native.serve_sql(app, "hum", "hum", MIGRATIONS),
    None => app.run_sql(MIGRATIONS),
}
```

The strings are the role and database, in that order. Use static strings and a static migration list: the listener retains them for reconnection. In socket mode the launcher takes an existing Docker volume **name**, not a host path or SQL URL. It mounts only the socket directory at `/pg`, read-only. The driver expects `.s.PGSQL.5432`, never answers password challenges and never falls back to TCP. The launcher rejects `HUM_DATABASE` and `HUM_NATIVE_STORE` in this mode.

By default each worker owns one connection for both reads and writes. To use fewer connections than workers, configure a [session pool](#pool). Startup checks the same append-only migration ledger as the hosted driver before binding HTTP. The first statement starts a repeatable-read, read-only transaction for reads or a serializable transaction for writes. Use trusted static SQL with `?` bindings for text, safe integers and null. Select distinct column names and return text or integer columns. Floating point, arbitrary PostgreSQL types and the full hosted query dialect are not supported. A request has [statement and result limits](sql.html#transactions); each statement has a five-second timeout and a two-second lock timeout. A waiting database call blocks that worker, not just one client.

A checked response below `400` can commit only if the transaction is active and no SQL call failed. A confirmed serialization, deadlock, lock or foreign-key conflict returns `409`, including a foreign-key violation detected at `COMMIT`. Other commit rejections with a confirmed rollback return `500`. In both cases the session remains usable.

Loss of synchronization discards the connection and returns `503`. Only a **later request that uses SQL** may reconnect. Routes such as the compiled stylesheet keep working without a connection. A missing reply or connection loss during commit does not tell you whether the write succeeded. Read the current state before acting again; Hum never replays the write.

Hum sends `BEGIN` and the first bound statement together, followed by one `Sync`. A failed `BEGIN` skips that statement. Each session prepares the two transaction starts separately from application SQL. Mutations without a result set skip `Describe`; queries still describe their portal on every execution. Only fixed, standalone transaction commands such as `COMMIT` use PostgreSQL’s simple query protocol. Hum still waits for the command result and `ReadyForQuery` before releasing a session.

Each PostgreSQL session keeps up to 64 named application statements. A plan belongs to one operation, SQL text and parameter type sequence: a 32-bit integer and a larger integer do not share a slot. Every execution validates and binds fresh values. Nulls and ordinary string bindings require a fresh parse for type inference. [Use `execute_typed`](sql.html#typed-writes) to bind strings explicitly as PostgreSQL `TEXT` on repeated writes. Extra shapes and SQL with quoted literals such as `'now'` also use unnamed statements. If PostgreSQL rejects a cached result type after a schema change, that request fails without replay. A later request can prepare the statement again. Reconnecting starts with an empty cache. The cache never stores rows or changes transaction boundaries.

`execute` and `execute_batch` share this cache. A repeated write can reuse a statement even within its first batch. Only PostgreSQL’s acknowledgement adds a plan to the session cache. When a statement fails in the middle of a batch, statements skipped by PostgreSQL are not treated as prepared.

## Use loopback TCP instead {#postgres-tcp}

To compare services over TCP or run without a socket volume, give Hum and a **disposable** PostgreSQL container the same network namespace. Only HTTP is published, on the host’s loopback interface. PostgreSQL listens on `127.0.0.1` inside that namespace. The following example permits passwordless access to **one database and role** there. Use only a trusted machine and do not attach other workloads to this namespace or network.

```sh
./hum build examples/api
pg=$(docker run -d -p 127.0.0.1:4317:4317 \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
  -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
  postgres:17-alpine -c listen_addresses=127.0.0.1)
docker exec "$pg" timeout 30 sh -c 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -qh 127.0.0.1; do sleep 1; done'
docker exec "$pg" psql -v ON_ERROR_STOP=1 -U postgres \
  -c 'CREATE ROLE hum LOGIN' -c 'CREATE DATABASE hum OWNER hum'
docker exec -u postgres "$pg" sh -ec \
  'sed -i "1i host hum hum 127.0.0.1/32 trust" "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"'
HUM_NATIVE_PG_TCP_CONTAINER="$pg" HUM_NATIVE_WORKERS=8 \
  HUM_NATIVE_PG_POOL=3 HUM_NATIVE_PG_READERS=2 ./hum native examples/api 4317
```

Try [creating a record](sql.html#records). Stop Hum first, then run `docker rm -fv "$pg"` to discard this example’s data. The database container owns the HTTP port mapping. If you use [machine keys](#keys), publish `127.0.0.1:4317:4318` instead. The CLI checks the selected HTTP binding before it starts the app. Do not publish port `5432`.

`HUM_NATIVE_PG_TCP_CONTAINER` takes a running container’s name or ID, not a hostname, password or URL. It selects `--postgres-tcp 127.0.0.1:5432`, never a socket fallback. The binary accepts only IPv4 loopback and a nonzero port. Failed sessions reconnect over the selected transport on a later request, not by replaying a write. Direct TCP has **no TLS or password authentication**. For another machine or an authenticated PostgreSQL deployment, use [the TLS connector](postgres.html#native-tls) or the hosted driver instead.

## Share PostgreSQL sessions {#pool}

With the private socket volume from the [local example](#postgres), start four HTTP workers sharing two database sessions:

```
HUM_NATIVE_WORKERS=4 HUM_NATIVE_PG_SOCKET="$socket" HUM_NATIVE_PG_POOL=2 ./hum native examples/api 4317
```

`HUM_NATIVE_PG_POOL` is optional. Set it to a single digit from `1` through the worker count. The launcher passes `--hum-native 4 --postgres 2` for this example; omit the pool size to keep one dedicated session per worker. Pooling limits database connections, not accepted HTTP sockets.

The first SQL call checks out a session. Every statement in that request, including the final `COMMIT` or `ROLLBACK`, uses the same session. Once PostgreSQL confirms it is idle, another worker can reuse it, even while the first client is still receiving its response. Requests that do not call SQL need no lease. When all sessions are leased, workers queue in arrival order for up to two seconds; a checkout timeout returns `503` without issuing SQL. A lost session leaves a vacant slot that a later SQL request can reconnect and validate against the migration history. A failed reconnect leaves that slot available for another request; no failed or uncertain write is replayed.

To reduce round trips while holding a writer, use [`db.execute_batch`](sql.html#pipeline) for writes whose input values are already known. The native driver sends one extended-protocol group, checks each command tag in order and waits for `ReadyForQuery`. A failed statement or count guard still vetoes commit. The [Dispatch example](dispatch-app.html#batch) uses the same code on the native and hosted listeners.

## Reserve read capacity {#readers}

To stop writes from using every database session, split the existing pool. This example budgets **three total sessions**, not five:

```
HUM_NATIVE_WORKERS=8 HUM_NATIVE_PG_SOCKET="$socket" HUM_NATIVE_PG_POOL=3 HUM_NATIVE_PG_READERS=2 ./hum native examples/api 4317
```

`HUM_NATIVE_PG_READERS` must be a positive single digit smaller than `HUM_NATIVE_PG_POOL`. This runs `--hum-native 8 --postgres 3 --readers 2`. GET and HEAD use two repeatable-read, read-only connections; writes share one serializable connection. OPTIONS and static responses that never use SQL take no lease. Both queues keep the same timeout and reconnect rules. A writer cannot borrow a reader, even if a reader is idle. Leave the setting unset for a single shared queue.

Check `pg_stat_activity.application_name` for `hum-native-reader` and `hum-native-writer` (unsplit sessions remain `hum-native`). Both use the same database, user and migration history. These are not replicas or separate privileges. For a SQL router, idle workers get first choice of new HTTP connections. On return of a pooled session, Hum wakes the first waiting worker rather than every waiter. A slow SQL call still occupies its HTTP worker. Reserving sessions does not reserve HTTP workers or guarantee a latency bound.

## Let writes use idle read capacity {#burst}

For short bursts of **independent** writes, share part of the read budget without opening more connections:

```sh
HUM_NATIVE_WORKERS=8 HUM_NATIVE_PG_SOCKET="$socket" \
  HUM_NATIVE_PG_POOL=4 HUM_NATIVE_PG_READERS=3 HUM_NATIVE_PG_BURST=2 \
  ./hum native examples/api 4317
```

This passes `--postgres 4 --readers 3 --burst 2`. One session stays available exclusively for reads, one exclusively for writes and two can do either. A request prefers an available dedicated connection, then an available shared one, before attempting to replace a lost connection. A returned session goes to the oldest eligible waiter, including when its connection needs replacing. Check `hum-native-flex` in `pg_stat_activity` for the shared sessions. No lease is preempted. The same limit applies over TCP and through the current TLS connector.

The burst count must be positive and smaller than the reader count. Omit it for a strict split. Multiple writers can now overlap; serializable transactions can conflict. Handle `409` by reloading current state. After a lost commit response, check durable state before deciding whether to retry. Never enable this to parallelize work that relies on a single writer's ordering. Compare checkout time with [request timing](#timing), and test both read and write latency on your workload.

If checkout dominates write latency, [compare the same four-session pool](benchmark.html#native-batch) with `HUM_NATIVE_PG_READERS=1` and `HUM_NATIVE_PG_BURST` unset. That gives you three dedicated writers, which cannot take reads even when idle.

## Time a PostgreSQL request {#timing}

On the private [records database](#postgres), start a listener with diagnostics enabled:

```sh
HUM_NATIVE_TIMING=1 HUM_NATIVE_WORKERS=4 HUM_NATIVE_PG_POOL=2 \
  HUM_NATIVE_PG_SOCKET="$socket" ./hum native examples/api 4317
```

In another terminal, use `curl -i http://127.0.0.1:4317/records/first`. Look for `Server-Timing` on responses that used SQL. A missing record can roll back rather than commit. Values are milliseconds, with three fractional digits:

- `pool` measures getting a session, including any reconnect and migration check. An already connected dedicated session reports zero. If another worker handed off a permit, `Hum-Pool-Handoff-Us` shows the **part of pool time**, in integer microseconds, from assigning the permit to the recipient resuming and releasing the queue lock. It includes notification, scheduling and lock contention. An immediate checkout or a timeout has no handoff header.
- `sql` sums statement calls, including the initial transaction start, wire time and result decoding. It is not PostgreSQL execution time alone.
- `commit` or `rollback` measures the final command **attempt**, not proof of success. A checkout timeout has neither. Check the HTTP status and stored state separately.
- `app` measures time in dispatch outside checkout and SQL, including request binding, single-statement parameter checks, user code and rendering the response body. It excludes finalization, HTTP headers and socket writes. It is elapsed time, not a CPU measurement.

No SQL text, parameters or keys appear in the header. Every admitted caller can see these times, so leave the setting off unless needed. The launcher accepts only `1` with native PostgreSQL. In a standalone image put `--timing` immediately before the database flag. See the [separate diagnostic runs](benchmark.html#diagnostics) for how to compare distributions.

## Use an existing router {#router}

Register the routes once. Import `hum::Native` and select the transport at the end of `main`:

```rt
match Native::from_args()? {
    Some(native) => native.stylesheet(include_str!("app.css")).serve_stored(app),
    None => app.run_stored(),
}
```

No arguments selects the hosted branch. For a router without `Snapshot`, use `native.serve(app)` and `app.run()` instead. `--hum-native` selects one native worker; `--hum-native N` accepts a single digit from 1 through 8. `HUM_NATIVE_KEYS` adds `--keys` immediately after the worker count, with no value. Optional session and quota flags go [after `--keys`](#native-quota), before storage flags. `HUM_NATIVE_STORE` adds `--store` for `serve_stored`; `HUM_NATIVE_PG_SOCKET` adds `--postgres` for `serve_postgres`. For example, a keyed four-worker listener sharing two PostgreSQL sessions receives `--hum-native 4 --keys --postgres 2`. Without a storage flag the task board stays in memory; the SQL examples require [SQLite](#sqlite) or a PostgreSQL endpoint. Hosted `HUM_KEYS`, account and identity settings are not native alternatives. Rebuild custom applications and use `Native::from_args()` to honor the launcher configuration.

The stylesheet is optional: `native.serve(app)` serves HTML without a style link. Rattle resolves `include_str!` inside the crate root directory. The server starter links `src/app.css` to `../app.css` so both modes use one file. For an existing hosted app, run `ln -s ../app.css src/app.css` from its package directory, then rebuild. Edit the original `app.css` and rebuild to change the compiled style. `stylesheet` registers `GET /app.css`; leave that route free. It uses the router’s normal path validation, `HEAD`, `OPTIONS` and global middleware. The socket writer borrows the static bytes rather than cloning the file for each request. No request path is resolved against a directory. Pages may load the compiled stylesheet. [Relay](streams.html#native-relay) also supplies a reviewed same-origin module with `native.script(...)`.

The native entry point consumes the router and returns `std::io::Result<()>`. Routes, guards and middleware use the same dispatch as `Router::handle`. Without keys, `req.user()` is absent. With a machine key or its handle, it is the mapped user. A live [bearer handle](#native-sessions) or [native browser session](#login) sets `req.has_session()` on the native listener. Socket operations are unconfined effects; the program uses the TCP implementation from [pinned Rattle](https://github.com/anthropics/rattle/blob/3237c1496/rattle/library/third_party/rust/std/src/net/tcp.rt), not a new verified HTTP stack.

## Use multiple workers {#workers}

By default one socket loop serves every client. For an unkeyed app whose state is neither `Send` nor `Sync`, use `app.run_native()` directly. `run_native()`, `run_native_workers()` and `Native::new(...)` support anonymous `watch`, `routes` and `openapi`. They refuse launcher options for credentials, storage or a local port instead of silently ignoring them. Use `Native::from_args()` as shown above for those options, `pack` and `release`. The configurable `Native::serve` entry point requires `S: Send + Sync`. To opt into multiple workers, start the example with:

```
HUM_NATIVE_WORKERS=4 ./hum native examples/native 4317
```

`Router::run_native_workers(self, workers: usize)` requires `S: Send + Sync`. It accepts 1 through 8; 1 uses the single-threaded loop. Other counts return `InvalidInput` before binding. With two or more workers, Rattle threads accept on one nonblocking listener and share one state. Different connections can run `read` handlers in parallel. Handlers registered with `get`, `post`, `put`, `patch` or `delete` get exclusive access, even if a `get` handler is reached by `HEAD`. Guards and after hooks run under the same lock as their handler. The lock is released before writing the response to the socket.

An idle connection does not hold the state lock. A long handler still delays other connections on its worker; a long write also blocks all other handlers that need the state. Workers cannot interrupt a hung handler. A thread creation or fatal listener error asks all workers to stop, waits for them to finish, and returns an error rather than silently serving with a smaller pool. In pinned Rattle a panic aborts the process, not just one worker. In-memory state is lost on exit.

## Know the boundary {#boundary}

In container mode, `--hum-native` binds `0.0.0.0` **inside** the container so Docker can forward a port. It uses port `4317` for anonymous access and `4318` only after loading a valid key file. A keyed launch never forwards to the anonymous port, even with an older cached executable. The CLI publishes that port only on `127.0.0.1`. Outside Docker, use [loopback mode](#pack) on a trusted host. Never publish on all interfaces or attach untrusted peers to the Docker network. A loopback Host header is not authentication: any local program or reachable container can supply it. This prototype is not a public-facing server.

The listener accepts a local path and optional query, one `Host` (`127.0.0.1`, `localhost` or `[::1]`, optionally with a decimal port), and at most one `Origin`, which must exactly equal `http://` plus that Host. Cross-site and same-site-but-different-origin Fetch Metadata requests are denied. Command-line requests may omit Origin. [Machine keys](#keys) do not relax these checks. There is no CORS mode, trusted proxy identity, hosted account service or incoming TLS.

## Reuse a connection {#connections}

HTTP/1.1 connections are persistent by default. Send another request after reading the previous response, or pipeline requests on the same socket. Responses arrive in request order. `HEAD` reports the same representation length as `GET` but sends no body. `204` and `304` have no body; `205` has zero length. Do not wait for EOF to find the end of an ordinary response: read its `Content-Length` bytes.

The server sends `Connection: close` for a client’s `close` option, a framing error, or the final allowed response (128 by default). It does not dispatch any further bytes on that socket. Open a fresh connection for the next request. Do not automatically replay a mutation if a connection disappears before you read its response: the handler may already have run.

Up to 64 accepted sockets share one router. These slots are divided among the workers; adding threads does not increase the total. A connection stays with the worker that accepted it. Each socket has its own input buffer, response cursor and deadline. Each loop reads or writes a bounded chunk per socket per turn. When no socket can progress, Linux `select` waits for readiness or the nearest deadline. The Rattle interface requires socket descriptors below 1024. When all slots are occupied, new connections wait in the operating system’s bounded accept queue.

If Linux temporarily runs out of file descriptors, socket buffers or memory while accepting a connection, the affected worker pauses admission for 100 milliseconds. It can still serve existing connections and resume admission after resources become available. This does not reserve space in the queue or guarantee that callers will not time out. Watch `accept_backoffs` and `active` with [process control](platform.html#control).

## Request and response limits {#limits}

Set `HUM_NATIVE_MAX_BODY` to 1–65,536 bytes or `HUM_NATIVE_MAX_REQUESTS` to 1–128 requests per connection to lower either limit. Use decimal digits without padding or a sign. The defaults are the upper bounds. For a valid request head declaring a body above the configured limit, the listener sends `413` and closes without waiting for the body. This applies to binary uploads and the entire multipart form, not to WebSocket messages. These are not per-user quotas. See [process-local counters and graceful shutdown](platform.html#control).

The request head is limited to 8,192 bytes including its terminator, 32 headers, and a 4,096-byte target. Requests use CRLF and ASCII headers with alphanumeric or hyphenated names. An absent `Content-Length` means zero bytes. A nonempty body needs exactly one decimal `Content-Length`, at most 65,536 bytes, and a supported media type: UTF-8 JSON, plain text, URL-encoded form data, or supported binary and multipart uploads. GET, HEAD and OPTIONS do not accept nonempty bodies. Chunked framing, compression, upgrades other than [WebSocket](streams.html#native-relay), trailers and `Expect: 100-continue` are unsupported. Invalid framing is rejected rather than reinterpreted as another request.

An idle socket closes silently after five seconds. Once reading a request starts, the whole head and body share a five-second budget; sending another byte does not renew it. A partial request that expires receives `408` and closes. Each response gets a separate two-second write budget. A disconnect or missed write deadline discards that client’s pending output, not the router’s state.

Native responses support JSON, text, rendered HTML, redirects, empty replies, compiled page assets and [live streams](streams.html#native-relay). A stylesheet larger than 2 MiB is rejected before the listener binds. An ordinary application body larger than 2 MiB or a title larger than 4,096 bytes is replaced with an error. The counter can also [save and download binary objects](#objects). Static directories and hosted deployment services require the [hosted server](http.html).
