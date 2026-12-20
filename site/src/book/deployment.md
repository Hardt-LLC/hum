# CLI and deployment

Build an app, check its behavior, and run a single instance on a private network.

## Install the project generator {#install}

On macOS or Linux, use Python 3.8+ to install the generator under your home directory. From the [pinned release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.7), save `install-hum.py` and `hum-cli.tar.gz.sha256` in a new directory. Inspect the installer before running it. The checksum file must come from the trusted release, not from the copy of the archive you want to check.

```
python3 install-hum.py --sha256 "$(awk '{print $1}' hum-cli.tar.gz.sha256)"
export PATH="$HOME/.local/bin:$PATH"
hum --version
hum new --server my-site
cd my-site
./hum doctor
./hum watch
```

The installer downloads `hum-cli.tar.gz` from the exact release over HTTPS, verifies SHA-256, then installs regular files. It does not run the downloaded launcher, use sudo, install packages or edit shell profiles. To keep the command on your PATH, add the export to your shell profile yourself. The global command supports `new`, `doctor`, `--help` and `--version`. Use the project's `./hum` for builds and adapter management.

For an offline install, save the same release archive alongside its trusted checksum and pass `--archive ./hum-cli.tar.gz` to the installer. No network or Docker is needed to install or scaffold; the first build needs the [build prerequisites](index.html#prerequisites), toolchain image and Bazel dependencies. If release assets are unavailable, use `./hum new` in a checkout. Maintainers can exercise the installer against a locally packed CLI without downloading a release:

```
node --test tests/new.test.mjs
```

Use `--prefix "$HOME/tools"` to choose a different prefix, and put that prefix's `bin` on PATH. Install directories must belong to you and must not be symlinks or writable by group or others. The installer refuses to replace an existing `bin/hum` or version directory. To uninstall, check the target with `readlink "$HOME/.local/bin/hum"`. If it points to this installation, remove just that link and `~/.local/share/hum/v0.1.0-alpha.7`. Substitute your prefix if you used one. Your generated projects are unaffected.

On Linux the build container mounts the project read-only without permission overrides. The generated files respect your shell’s `umask`. If you use a private mask such as `077`, create a private parent directory, then generate the project inside it with `(umask 022; hum new --server board)`. Only `board` is mounted. Keep credentials outside that directory.

## Local commands {#cli}

Run these commands from the project root. The default package is `app` in a starter project and `examples/desk` in the framework checkout. The default port is `4317`.

`hum new [--server|--sql|--jobs] <destination>`
: Create a [snapshot server](http.html#start) with `--server`, [Dispatch](dispatch-app.html#start) with `--sql`, a [background job service](jobs.html#reports) with `--jobs`, or a [counter](first-app.html#package) without a flag. The parent directory must exist and the destination must not. In a framework checkout use `./hum new` instead. Generated projects use SQLite by default when storage is needed; no adapter install is required.
`./hum doctor`
: Check Node, SQLite, tar, Docker, the cached toolchain and optional packages. Missing prerequisites exit nonzero. Warnings include an uncached image or low memory. The check does not pull an image or connect to your application database.
`./hum add postgres identity websocket redis`
: Choose one or more adapters. A standalone starter installs pinned packages with npm under `host/`. Keep `host/package.json`, `host/package-lock.json` and `host/runtime-lock.json` in source control. Restore with `npm ci --prefix host --ignore-scripts`. The framework checkout uses its root manifest and installs the development tools as well.
`./hum migrate [package]`
: Check the last built SQL application’s migration history and apply pending steps, without binding a port or starting jobs. Run `./hum build [package]` first. Stop a SQLite server before this command. The database defaults to `.hum/data/<package>.sqlite`; set `HUM_DATABASE` to a persistent file or a [PostgreSQL URL](postgres.html#configure). The command rejects in-memory databases and non-SQL applications.
`./hum export [package]`
: Build an experimental [browser export](browser.html#export) for a static host. `./hum export site` builds the overview, guide, demos and downloads.

`./hum dev [package] [port]`
: Build and serve on loopback, without authentication by default. `Router::run` keeps the shared model in memory. `Router::run_stored` saves a [snapshot](state.html). `Router::run_sql` serves [SQL transactions](sql.html). `run(model)` starts a separate model per document.
`./hum key USER KEY_FILE`
: Add a generated [access key](state.html#keys) for an HTTP router. The file path is relative to the caller. Keep it outside the build workspace.
`./hum watch [package] [port]`
: Build, serve and recheck after saves in the package, `lib/`, the launcher or root Bazel settings. A failed build leaves the last checked app available. A successful check restarts an HTTP router and reopens any stored model. For a live document, refresh to start a new model. Stop with Ctrl+C.
`./hum build [package]`
: Compile into `.hum/bin/`. Set `HUM_BAZEL_CACHE` to choose a Docker volume for Bazel.
`./hum serve [package] [port]`
: Serve the existing binary with the package’s `app.css`, if present.
`./hum native [package] [port]`
: Launch a previously built app with `--hum-native`. Set `HUM_NATIVE_WORKERS` to pass a worker count from 1 to 8. The [experimental listener](native.html) serves HTTP directly in Rattle. It does not enforce host authentication. The default package in a full checkout is `examples/native`.
`./hum worker [package] [args...]`
: Run the binary over stdin and stdout without an HTTP server. Arguments after the package go to the binary.

For example, `./hum watch examples/counter 4318` keeps existing tabs running while you edit the counter. Adding or removing `app.css` or changing the launcher restarts the server. `./hum watch site` uses port `4321` by default and restarts after each successful check to pick up the new pages and assets.

## Run the tests {#tests}

In a starter, `./hum test` builds the app and runs the Rattle library tests. In a full checkout, use Python 3.8+ for the installer tests and Node 24.16+ LTS or 26.1+, and install the pinned adapters and browser dependencies first. The command builds the examples and [this site](index.html#site) and runs the Node tests. Render the site to exercise the browser examples:

```
npm ci --ignore-scripts
./hum test
node site/build.mjs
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

## Limits and shutdown {#limits}

By default a release host allows 240 app requests per user per minute. An [HTTP router](http.html#process) has one writer, up to eight optional [read workers](state.html#readers) and room for 32 concurrent requests. Behind the proxy, methods other than GET, HEAD and OPTIONS require the configured HTTPS origin in the `Origin` header.

A live app allows 32 documents, 6 per user by default. The per-user limits return `429`; a full instance rejects new documents with `503`.

Idle document workers expire after 15 minutes. A subsequent event returns `410`. A router has no idle timeout. In either mode a frame taking longer than 30 seconds returns `504`. Do not automatically retry actions with unknown outcomes.

On shutdown the host allows 15 seconds for in-flight requests. Replacing the instance ends local sessions and discards in-memory models. [Redis sessions](redis.html#sessions) can outlive the host. Stored models reopen from the last committed snapshot. Notify users before deploying.
