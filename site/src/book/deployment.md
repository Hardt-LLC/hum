# CLI and deployment

Build an app, check its behavior, and run a single instance on a private network.

## Install the project generator {#install}

On macOS or Linux, use Python 3.8+ to install the generator under your home directory. Save `install-hum.py` and `hum-cli.tar.gz.sha256` from [v0.1.0-alpha.32](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.32) in a new directory. Inspect the installer before running it. Use the checksum from the trusted release. Computing a checksum from an untrusted copy of the archive does not verify its origin.

```
python3 install-hum.py --sha256-file hum-cli.tar.gz.sha256
export PATH="$HOME/.local/bin:$PATH"
hum --version
hum new --native --server my-site
cd my-site
./hum doctor
./hum watch
```

For a database-backed API instead of the in-memory board, run `hum generate resource tickets title:text priority:integer active:bool --native` in a fresh directory. Follow the [resource guide](native.html#resource) to create the first row, or [inspect migrations](native.html#migrations) before starting the server. Neither native starter needs Node.js.

For related tables, use the [projects and tasks schema](native.html#models) with `hum generate models tracker models.json --native --admin`. The generated JSON API and HTML dashboard both require an account with the `admin` role. Preview a new schema with `hum generate models tracker next.json --native --update --plan-json`. Applying a plan changes the generated source, not the database.

The installer downloads `hum-cli.tar.gz` from the exact release over HTTPS, verifies SHA-256, then installs regular files. It does not run the downloaded launcher, use sudo, install packages or edit shell profiles. To keep the command on your PATH, add the export to your shell profile yourself. The global command supports `new`, `generate`, [account](native.html#accounts), `doctor`, `--help` and `--version`. Use the project's `./hum` for builds and adapter management.

**Check a local copy before installing.** Save `hum-cli.tar.gz` from the same release alongside the installer and checksum. The first command verifies the digest and unpacks the archive in a temporary directory without installing anything. The second installs that copy, checking it again.

```
python3 install-hum.py --archive hum-cli.tar.gz --sha256-file hum-cli.tar.gz.sha256 --verify-only &&
python3 install-hum.py --archive hum-cli.tar.gz --sha256-file hum-cli.tar.gz.sha256
```

With these files, installing and creating a starter with `hum new --native` need neither a network nor Docker. The first `generate models --native` command, even a preview, builds the Rattle planner. Like the first app build, it needs the [build prerequisites](index.html#prerequisites) and access to uncached Bazel dependencies. Use the default toolchain image or a [local Linux toolchain](native.html#local-rattle). Maintainers can exercise the installer against a locally packed CLI without downloading a release:

```
node --test tests/new.test.mjs
```

Use `--prefix "$HOME/tools"` to choose a different prefix, and put that prefix's `bin` on PATH. Install directories must belong to you and must not be symlinks or writable by group or others. The installer refuses to replace an existing `bin/hum` or version directory. To uninstall, check the target with `readlink "$HOME/.local/bin/hum"`. If it points to this installation, remove just that link and `~/.local/share/hum/v0.1.0-alpha.32`. Substitute your prefix if you used one.

Installing a new generator does not upgrade existing projects. Each project owns its launcher, host and Rattle sources. Before using [batched writes](sql.html#pipeline), update the host and library together and rebuild the worker. Check [generic handler error types](http.html#api-route) when recompiling. For Triage, [check the starting version](triage.html#persistence) before switching hosts. An alpha.19 inbox needs the comments migration. An alpha.20 inbox already has the alpha.21 schema.

On Linux the build container mounts the project read-only without permission overrides. The generated files respect your shell’s `umask`. If you use a private mask such as `077`, create a private parent directory, then generate the project inside it with `(umask 022; hum new --server board)`. Only `board` is mounted. Keep credentials outside that directory.

## Local commands {#cli}

Run these commands from the project root. The default package is `app` in a starter project and `examples/desk` in the framework checkout. The default port is `4317`.

For **native** projects, use the [native command guide](native.html#project). `hum doctor --native` checks the build environment without Node. In a generated native project `./hum doctor` does the same. `./hum pack` exports a [standalone Linux executable](native.html#pack) and `./hum release` builds a [minimal image](native.html#image). The hosted commands below describe projects generated **without** `--native`.

`hum new --list`
: List all starters. Pass `--dry-run` before the destination to preview project creation without writing files.
`hum new --native [--server|--api|--sql|--jobs|--triage|--relay|--oncall] [--ci] [--dry-run] <destination>`
: Create a [native Rattle HTTP app](native.html#project) without Node or npm. Omit the second flag for the counter. Run `./hum dev` in the new directory after configuring any required storage or keys.
`hum new [--server|--api|--sql|--jobs|--fieldnotes|--relay|--triage|--oncall] [--postgres] [--ci] [--dry-run] <destination>`
: With `--api`, `--sql`, `--jobs`, `--fieldnotes`, `--oncall` or `--triage`, add `--postgres` to generate pinned PostgreSQL manifests. Run `npm ci --prefix host --ignore-scripts` and set `HUM_DATABASE` before starting. The flag does not connect to a database or run npm during creation.
: Choose `--oncall` for the [incident desk and Gin migration guide](gin.html). Use `HUM_VISITS=1 ./hum watch` for [partial page navigation](views.html#visits) on a hosted HTTP router. You can also enable it with `dev`, `serve` or at image build time with `release`. It uses the same module slot as `HUM_PAGE_SCRIPT`; do not set both.
: Create a [snapshot server](http.html#start) with `--server`, a [versioned records API](sql.html#records) with `--api`, [Dispatch](dispatch-app.html#start) with `--sql`, a [background job service](jobs.html#reports) with `--jobs`, [Fieldnotes](fieldnotes.html) with `--fieldnotes`, [Relay](streams.html#relay) with `--relay`, [Triage](triage.html) with `--triage`, or a [counter](first-app.html#package) without a flag. Add `--ci` for a [GitHub Actions check](#tests). The parent directory must exist and the destination must not. In a framework checkout use `./hum new` instead. Generated projects use SQLite by default when storage is needed. Relay includes pinned WebSocket manifests under `host/`. Commit both manifests so CI can restore the adapter. Run `./hum add websocket` before testing locally.
`hum generate resource <name> <field>:<text|integer|bool>... [--native] [--ci] [--dry-run]`
: Add `--native` for a [Rattle resource with SQLite or PostgreSQL](native.html#resource). The generator requires Bash and awk, not Node. Build before using [native migration commands](native.html#migrations).
: [Generate a standalone SQL API](first-app.html#generate-resource) with a migration, typed inputs, OpenAPI and HTTP tests. Preview with `hum generate resource tickets title:text priority:integer active:bool --dry-run`. Remove `--dry-run` to create `tickets`, then run `cd tickets && ./hum test`. Use `./hum generate` in a framework checkout.
`hum generate models <name> <schema.json> --native [--admin] [--ci] [--dry-run]`
: Build [related APIs and optional administration pages](native.html#models) with Rattle, Bash and awk. Use `--native --update` instead of the creation flags for a preview, `--check --plan-json` for CI, or `--apply` to replace generated source. Native projects carry their own declaration history and do not use `--previous`.
`./hum account list FILE`
: List [native accounts](native.html#accounts) and roles without revealing keys. Use `./hum account add USER FILE --roles admin` to create an administrator. Only the new key goes to standard output. Keep it private.
`hum generate models <name> <schema.json> [--admin] [--ci] [--dry-run]`
: [Generate related SQL resources](first-app.html#generate-models) with search, sorting, summaries and reference traversal. Declare parents before children. Add `--admin` for [server-rendered pages and a role-protected API](first-app.html#admin). The command reads a local JSON file, not an existing database. It does not overwrite a project or rewrite applied migrations.
`hum generate models <name> <schema.json> --update [--previous old.json] [--apply]`
: From the project’s parent, [preview additions](first-app.html#update-models) against the generated files. Include a typed default for each new scalar on an existing table. Use `--previous` only to adopt an unmodified project without a manifest. `--apply` updates files, not the database. Review and build them, back up the database, then check and apply the migrations separately.
`./hum identity check <config> [--origin https://app.example]`
: Check [identity settings](identity.html) and inspect the callback URI without sending credentials to a provider. Use the deployed origin for a production configuration.
`./hum fmt [package] [--check]`
: Run the pinned upstream Rattle formatter on the package’s `.rt` sources. The first run builds the formatter. A parser failure leaves originals untouched. `--check` reports files that would change and exits nonzero without writing. Nested Bazel packages and standalone AnTT files are excluded.
`./hum check [package]`
: Compile the app, check its verdict and run the Hum library tests without starting a listener. Compiler output keeps its original locations; Hum adds hints for common syntax, borrow, proof and build errors. Run `./hum test` for the HTTP integration tests as well.
`./hum openapi [package]`
: Build and [export the router’s OpenAPI JSON](openapi.html#export) on stdout without opening a port or a store. Defaults to `examples/server` in a checkout.
`./hum routes [package] [--json]`
: List the operations in the app’s [OpenAPI document](openapi.html#export) without starting HTTP or running migrations. Inspect methods, paths, summaries and operation IDs in document order. Use `./hum routes --json` for an array of objects with `method`, `path` and, when supplied, `summary` and `operationId`. Undocumented endpoints and proxy rules are not inferred.
`./hum doctor`
: Check Node, SQLite, tar, Docker, the cached toolchain and optional packages. Missing prerequisites exit nonzero. Warnings include an uncached image or low memory. The check does not pull an image or connect to your application database.
`./hum add postgres identity websocket redis s3`
: Choose one or more adapters. A standalone starter installs pinned packages with npm under `host/`. Keep `host/package.json`, `host/package-lock.json` and `host/runtime-lock.json` in source control. Restore with `npm ci --prefix host --ignore-scripts`. The framework checkout uses its root manifest and installs the development tools as well.
`./hum package search [TEXT]`
: [Find a bundled library](packages.html#install), then run `./hum package versions NAME` and `./hum package install NAME VERSION`. Switch catalog releases with `./hum package update NAME VERSION`. Versions are exact, never ranges.
`./hum package status [--json]`
: Inspect locked and installed packages [offline](packages.html#restore). Missing or altered files make the command fail. Restore missing pins with `./hum package restore`, then run `./hum package verify` before building. Review altered files separately; restore never overwrites them. `./hum doctor` also checks these inputs.
`./hum package install NAME github OWNER/REPO COMMIT PACKAGE_PATH`
: [Pin a Rattle dependency](packages.html#install) and generate its Bazel target. Use `./hum package list`, `./hum package verify` and `./hum package restore` to inspect the lock, check offline and restore missing sources. Every build verifies the installed set before running Docker.
`./hum migrate [package] [--status|--check|--manifest]`
: Check the last built SQL application’s migration history and apply pending steps, without binding a port or starting jobs. Run `./hum build [package]` first. Stop a SQLite server before this command. The database defaults to `.hum/data/<package>.sqlite`; set `HUM_DATABASE` to a persistent file or a [PostgreSQL URL](postgres.html#configure). The command rejects in-memory databases and non-SQL applications.
: [Inspect without applying](sql.html#migrations) with `--status`. Add `--check` instead to exit 2 when migrations are pending. An incompatible history fails either command.
: `--manifest` prints the complete migration list from the built worker without opening the database. For a [reviewed additive rollout](postgres.html#compatible-rollout), install the next build's approved manifest as `migrations.json` in the private secrets directory. Only for the old compatibility-aware release, set `HUM_MIGRATIONS_COMPAT="$HUM_SECRETS_DIR/migrations.json"` when running `./hum deploy`. The launcher adds `deploy/compat.yaml`, mounts it read-only at `/run/secrets/hum_migrations` and includes the file in rollback checks. Make the file readable to the container user. Unset the variable before deploying the new release. Do not use this to skip reviewing data and handler compatibility.
`./hum export [package]`
: Build an experimental [browser export](browser.html#export) for a static host. `./hum export site` builds the overview, guide, demos and downloads.

`./hum dev [package] [port]`
: Build and serve on loopback, without authentication by default. `Router::run` keeps the shared model in memory. `Router::run_stored` saves a [snapshot](state.html). `Router::run_sql` serves [SQL transactions](sql.html). `run(model)` starts a separate model per document.
`./hum key USER KEY_FILE [--roles ROLE[,ROLE...]]`
: Add a generated [access key](state.html#keys) for an HTTP router. The file path is relative to the caller. Keep it outside the build workspace.
`./hum watch [package] [port]`
: Build, serve and recheck after saves in the package, `lib/`, locked dependencies, the launcher or root Bazel settings. A configured [page module](streams.html#relay) is checked for readability and saved with the matching HTTP build. Watch groups nearby edits and skips saves that leave file contents unchanged. If a compiler input is rewritten during compilation, the candidate is discarded and watch checks the latest save. A successful check restarts an HTTP router and reopens any stored model. For a live document, refresh to start a new model. Stop with Ctrl+C.
`./hum build [package]`
: Compile into `.hum/bin/`. Set `HUM_BAZEL_CACHE` to choose a Docker volume for Bazel. To share checked build steps between fresh workspaces, set `HUM_BAZEL_ACTION_CACHE` to a separate Docker volume or, with `HUM_LOCAL_RATTLE`, an absolute directory. Use only trusted caches from the same toolchain. Tests still run on a cache hit.
`./hum serve [package] [port]`
: Serve the existing binary with the package’s `app.css`, if present.
`./hum native [package] [port]`
: With `HUM_NATIVE_KEYS`, set `HUM_NATIVE_SESSION_TTL` to issue [expiring bearer sessions](native.html#native-sessions) or `HUM_NATIVE_RATE_LIMIT` to [limit each key](native.html#native-quota) across workers and handles. Neither setting enables browser cookies.
: Launch a previously built app with `--hum-native`. Set `HUM_NATIVE_WORKERS` to a worker count from 1 to 8. Choose `HUM_NATIVE_STORE` for [a snapshot](native.html#store) or `HUM_NATIVE_PG_SOCKET` for [local PostgreSQL](native.html#postgres), according to the app’s entry point. Use [`HUM_NATIVE_KEYS`](native.html#keys) to require machine bearer keys. Hosted credentials are not accepted. The default package in a full checkout is `examples/native`.
: For a disposable database sharing a network namespace, use [loopback TCP](native.html#postgres-tcp) with `HUM_NATIVE_PG_TCP_CONTAINER` instead of the socket volume. For remote databases, use the TLS connector below.
`./hum pg-tunnel {up|socket|down} NAME`
: Start, locate or remove a [verified PostgreSQL connector](postgres.html#native-tls). Pass its socket volume to `HUM_NATIVE_PG_SOCKET`. Set `HUM_NATIVE_PG_POOL` to [share connections](native.html#pool) and `HUM_NATIVE_PG_READERS` to [reserve some for reads](native.html#readers). This verifies the database link, not the HTTP client.
`./hum worker [package] [args...]`
: Run the binary over stdin and stdout without an HTTP server. Arguments after the package go to the binary.

For example, run `./hum watch examples/counter 4318`, edit `app.css`, then refresh. A stylesheet-only edit doesn't invoke the compiler or reset existing sessions. Adding or removing the stylesheet restarts the host so pages gain or lose their stylesheet link. Keep `app.css` inside the workspace. If the watched Rattle sources use file embedding such as `include_str!`, watch checks stylesheet changes too, so a native binary doesn't keep an older embedded style. Changing the launcher also restarts the server. `./hum watch site` uses port `4321` by default and restarts after each successful check to pick up matching pages and assets.

If a check fails, look above the watch status line for the compiler’s original error. `check` and `watch` point to editable files and related move or borrow sites when available. Before the first successful check no app is serving. After that, a failed or superseded check leaves the last checked binary and assets in place. Even a stylesheet edit waits if the build is broken. Fix the reported error and save; after a failed check, resaving a build input retries it even if the contents are identical. Wait for the recovery message before refreshing. Diagnostics stay in the terminal rather than being served to browsers.

## Run the tests {#tests}

`hum new --api --ci records` includes `.github/workflows/hum.yml`. Push the generated project to a GitHub repository with Actions enabled. The workflow runs `./hum test` on pushes to `main` and manual dispatches. It uses a Linux runner and Node 24, restores locked adapters if present, and does not deploy the app. It does not execute unreviewed pull requests. Without `--ci` the generator leaves out the workflow.

In a starter, `./hum test` builds the app, runs the Rattle library tests, then runs `tests/*.test.mjs` if present. The server starter includes a [test client example](http.html#testing) that submits a form and completes the new task over HTTP. Adapt this test when changing the example routes.

**Working on Hum itself?** In a framework checkout, choose one of these checks while editing. They do not change the test command in generated apps.

- `./hum test bench` checks the HTTP load generator, service clients and evidence readers without building any apps. Use Go 1.25+ and Node.
- `./hum test http` builds just the native counter, checks connection limits, descriptor pressure and shutdown, then runs two short [load windows](benchmark.html#native-pairs).
- `./hum test http --no-build` runs the same socket checks against the last counter executable. Use this when changing the test harness. **Omit the flag after editing Rattle code** or you will test the old program.
- `HUM_BROWSER=chrome ./hum test site` builds the guide and demos, checks the publisher and download archives, and opens the examples in Chrome. Install the browser dependencies first.

In a full checkout, use Python 3.8+ for the installer tests, Node 24.16+ LTS or 26.1+ for hosted and browser tests, and Go 1.20+ for the static publisher. Building the [Linux CLI and gateway](platform.html) from source needs Go 1.25+, a C toolchain and the SQLite amalgamation pinned in the Dockerfile. After exporting the site and building On-call, run `bash native/package.sh .hum/release` on Linux x86-64. Install the pinned adapters and browser dependencies first. The test command builds the examples and [this site](index.html#site). Render the site from those binaries to exercise the browser examples:

```
npm ci --ignore-scripts
./hum test
bash site/build.sh
HUM_BROWSER=chrome npm run test:browser
HUM_BROWSER=chrome npm run test:site
HUM_BROWSER=chrome npm run test:export
```

Without Chrome, run `npx playwright install chromium` after `npm ci` and omit `HUM_BROWSER=chrome`.

## Package a private app {#release}

> Do not expose the Hum server to the public internet. Release mode does not resolve the known issues in [Rattle and AnTT](https://github.com/anthropics/rattle#security-considerations). Use trusted users, code, machines and caches. Keep secrets outside the checkout.

On a trusted build host, package both examples and run the release tests with temporary accounts:

```
./hum release examples/desk hum-desk:local
./hum release examples/server hum-server:local
HUM_BROWSER=chrome npm run test:release
```

The release command runs the library tests and checks for the app’s verdict before packaging the native binary, host, browser script and CSS. The host and app share one container and user ID. Installed PostgreSQL, Redis, identity and WebSocket adapters are rebuilt from their lockfile pins with npm, without running install scripts or copying an application’s `node_modules` directory. Install the adapters you intend to use before building an image.

For a private, interactive copy of this guide, run `./hum release site hum-site:local` and set `HUM_IMAGE=hum-site:local` for Compose. This image includes the same downloadable source archive as the static site. Review its contents before sharing it.

For deployment, use x86-64-v3 Linux with Docker Engine 25 or later and Compose v2. Follow **Run on a private network** in the README included with the [source download](../hum.tar.gz) to set up proxy credentials, TLS, startup checks and rollback. The supplied Compose file publishes only Caddy, on loopback by default.

For the server example set `HUM_IMAGE=hum-server:local`. Leave `app_data` in place across upgrades. It holds `/var/lib/hum/app.sqlite`. The proxy supplies `req.user()` by default. Add `-f deploy/keys.yaml` after `-f deploy/compose.yaml` and mount a key file as described in the README to require a [second sign-in](state.html#sessions).

To offer [both local and provider sign-in](identity.html#combined), install the identity adapter before building the release and use the `deploy/identity.yaml` overlay instead of `deploy/keys.yaml`. Set `HUM_AUTH_MODE=local-oidc`, provide a separate `HUM_ACCOUNTS` path on persistent storage, and mount a private outbox if using email. The proxy name must match the sign-in name. The two sources never share ownership or permissions by name.

For a listener that uses `Native::from_args()`, [package the Rattle binary alone](native.html#image) with `./hum release --native`. It does not run the hosted proxy, support Compose deployment or read hosted authentication settings.

## Preview and apply a deployment {#deploy}

After setting up the proxy secrets, use the project launcher instead of repeating Compose options by hand. Build or pull the reviewed application image first. Set `HUM_SECRETS_DIR` to the absolute directory holding the secret files. Export settings in the shell: the command does not load a project `.env`. Keep a distinct, stable `COMPOSE_PROJECT_NAME` per installation (default `hum`).

```sh
./hum deploy hum-server:local --keys
# Back up the data and check the pending schema changes first.
./hum deploy hum-server:local --keys --apply
```

Use `--keys` for the second sign-in, `--identity` for the identity overlay or neither for the base stack. Preview checks the Compose model, required files and the local release image's standard `/readyz` probe. It reports image IDs without starting services or applying migrations. Keep the previous image available. Even for a stopped app, the launcher refuses to change the database (`HUM_DATABASE`, default `/var/lib/hum/app.sqlite`) or drop or switch an existing key or identity mount, `HUM_ACCOUNTS`, `HUM_MAIL_DIR` or explicit `HUM_AUTH_MODE`. Review storage and sign-in changes separately. The launcher cannot detect a removed container or a different project name.

`--apply` pulls the pinned proxy if missing, recreates **both** services, waits up to 90 seconds for Compose readiness and checks the healthy app image against the preview from that invocation. Expect downtime and loss of local sessions. Startup can apply migrations. Verify the TLS certificate and sign-in through the proxy yourself. If the roll-out fails, inspect Compose status and logs and [restore dependencies](operations.html#recovery). Only redeploy the old image after confirming database compatibility or restoring a backup. There is no automatic schema rollback or volume removal.

For an [app-only rollback](operations.html#rollback), preview `./hum deploy "$PREVIOUS" --rollback-from "$CURRENT" --keys` with the exact local image IDs and the original authentication overlay. The launcher checks the recorded predecessor, deployment settings and secret files. After verifying schema compatibility, repeat with `--apply`. This leaves the proxy and volumes in place. Rehearse [worker and storage recovery](operations.html#drill) against the isolated test database, never against production data.

## Limits and shutdown {#limits}

By default a release host allows 240 app requests per user per minute. An [HTTP router](http.html#process) admits up to 32 concurrent requests. It starts with one worker; [PostgreSQL](postgres.html#pool) supports up to eight writers and eight readers. A [snapshot router](state.html#readers) supports up to eight readers and one writer. Behind the proxy, methods other than GET, HEAD and OPTIONS require the configured HTTPS origin in the `Origin` header.

A live app allows 32 documents, 6 per user by default. The per-user limits return `429`; a full instance rejects new documents with `503`.

Idle document workers expire after 15 minutes. A subsequent event returns `410`. A router has no idle timeout. In either mode a frame taking longer than 30 seconds returns `504`. Do not automatically retry actions with unknown outcomes.

On shutdown the host withdraws readiness, closes admission and allows 15 seconds for in-flight requests. On overlapping replicas, set [`HUM_PRE_DRAIN_MS`](operations.html#rolling-drain) to keep serving for up to 60 seconds **between** readiness withdrawal and closing admission. Compose allows 85 seconds before force-killing the container. Replacing a single instance still interrupts service and discards in-memory models. [Redis sessions](redis.html#sessions) can outlive the host. Stored models reopen from the last committed snapshot. Notify users before deploying.
