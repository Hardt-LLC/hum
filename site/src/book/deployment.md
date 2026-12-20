# CLI and deployment

Build an app, check its behavior, and run a single instance on a private network.

## Local commands {#cli}

Run these commands from the project root. The default package is `app` in a starter project and `examples/desk` in the framework checkout. The default port is `4317`.

`./hum new [--server|--sql] <destination>`
: In a framework checkout, create a [snapshot server](http.html#start) with `--server`, a [SQL app](dispatch-app.html#start) with `--sql`, or a [counter](first-app.html#package) without a flag. The directory must not exist.
`./hum doctor`
: Check Node, SQLite, tar, Docker, the cached toolchain and optional packages. Missing prerequisites exit nonzero. Warnings include an uncached image or low memory. The check does not pull an image or connect to your application database.
`./hum add postgres identity websocket`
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
: Launch a previously built app with `--hum-native`. The [experimental listener](native.html) serves HTTP directly in Rattle. It does not enforce host authentication. The default package in a full checkout is `examples/native`.
`./hum worker [package] [args...]`
: Run the binary over stdin and stdout without an HTTP server. Arguments after the package go to the binary.

For example, `./hum watch examples/counter 4318` keeps existing tabs running while you edit the counter. Adding or removing `app.css` or changing the launcher restarts the server. `./hum watch site` uses port `4321` by default and restarts after each successful check to pick up the new pages and assets.

## Run the tests {#tests}

In a starter, `./hum test` builds the app and runs the Rattle library tests. In a full checkout, use Node 24.16+ LTS or 26.1+ and install the pinned adapters and browser dependencies first. The command builds the examples and [this site](index.html#site) and runs the Node tests. Render the site to exercise the browser examples:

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

The release command runs the library tests and checks for the app’s verdict before packaging the native binary, host, browser script and CSS. The host and app share one container and user ID. Installed PostgreSQL, identity and WebSocket adapters are rebuilt from their lockfile pins with npm, without running install scripts or copying an application’s `node_modules` directory. Install the adapters you intend to use before building an image.

For a private, interactive copy of this guide, run `./hum release site hum-site:local` and set `HUM_IMAGE=hum-site:local` for Compose. This image includes the same downloadable source archive as the static site. Review its contents before sharing it.

For deployment, use x86-64-v3 Linux with Docker Engine 25 or later and Compose v2. Follow **Run on a private network** in the README included with the [source download](../hum.tar.gz) to set up proxy credentials, TLS, startup checks and rollback. The supplied Compose file publishes only Caddy, on loopback by default.

For the server example set `HUM_IMAGE=hum-server:local`. Leave `app_data` in place across upgrades. It holds `/var/lib/hum/app.sqlite`. The proxy supplies `req.user()` by default. Add `-f deploy/keys.yaml` after `-f deploy/compose.yaml` and mount a key file as described in the README to require a [second sign-in](state.html#sessions).

## Limits and shutdown {#limits}

By default a release host allows 240 app requests per user per minute. An [HTTP router](http.html#process) has one writer, up to eight optional [read workers](state.html#readers) and room for 32 concurrent requests. Behind the proxy, methods other than GET, HEAD and OPTIONS require the configured HTTPS origin in the `Origin` header.

A live app allows 32 documents, 6 per user by default. The per-user limits return `429`; a full instance rejects new documents with `503`.

Idle document workers expire after 15 minutes. A subsequent event returns `410`. A router has no idle timeout. In either mode a frame taking longer than 30 seconds returns `504`. Do not automatically retry actions with unknown outcomes.

On shutdown the host allows 15 seconds for in-flight requests. Replacing the instance ends all sessions and discards in-memory models. Stored models reopen from the last committed snapshot. Notify users before deploying.
