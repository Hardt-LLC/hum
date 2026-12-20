# CLI and deployment

Build an app, check its behavior, and run a single instance on a private network.

## Local commands {#cli}

Run these commands from the project root. The default package is `app` in a starter project and `examples/desk` in the framework checkout. The default port is `4317`.

`./hum new <destination>`
: In a framework checkout, create an independent [starter project](first-app.html#package) in a new directory.
`./hum export [package]`
: Build an experimental [browser export](browser.html#export) for a static host. `./hum export site` builds the overview, guide, demos and downloads.

`./hum dev [package] [port]`
: Build and serve the package on loopback, without authentication.
`./hum watch [package] [port]`
: Build, serve and recheck after saves in the package, `lib/`, the launcher or root Bazel settings. A failed build leaves the last checked app available. Refresh after a successful check to start a new model. Stop with Ctrl+C.
`./hum build [package]`
: Compile into `.hum/bin/`. Set `HUM_BAZEL_CACHE` to choose a Docker volume for Bazel.
`./hum serve [package] [port]`
: Serve the existing binary with the package’s `app.css`, if present.
`./hum worker [package] [args...]`
: Run the binary over stdin and stdout without an HTTP server. Arguments after the package go to the binary.

For example, `./hum watch examples/counter 4318` keeps existing tabs running while you edit the counter. Adding or removing `app.css` or changing the launcher restarts the server. `./hum watch site` uses port `4321` by default and restarts after each successful check to pick up the new pages and assets.

## Run the tests {#tests}

In a starter, `./hum test` builds the app and runs the Rattle library tests. In a full checkout, it also builds both examples and [this site](index.html#site) and runs the Node tests. Render the site and install Playwright to exercise both transports in Chrome:

```
./hum test
node site/build.mjs
npm ci
HUM_BROWSER=chrome npm run test:browser
HUM_BROWSER=chrome npm run test:site
HUM_BROWSER=chrome npm run test:export
```

Without Chrome, run `npx playwright install chromium` after `npm ci` and omit `HUM_BROWSER=chrome`.

## Package a private app {#release}

> Do not expose the Hum server to the public internet. Release mode does not resolve the known issues in [Rattle and AnTT](https://github.com/anthropics/rattle#security-considerations). Use trusted users, code, machines and caches. Keep secrets outside the checkout.

On a trusted build host, package the checklist and run the release test with temporary accounts:

```
./hum release examples/desk hum-desk:local
HUM_BROWSER=chrome npm run test:release
```

The release command runs the library tests and checks for the app’s verdict before packaging the native binary, host, browser script and CSS. The host and app share one container and user ID.

For a private, interactive copy of this guide, run `./hum release site hum-site:local` and set `HUM_IMAGE=hum-site:local` for Compose. This image includes the same downloadable source archive as the static site. Review its contents before sharing it.

For deployment, use x86-64-v3 Linux with Docker Engine 25 or later and Compose v2. Follow **Run on a private network** in the README included with the [source download](../hum.tar.gz) to set up proxy credentials, TLS, startup checks and rollback. The supplied Compose file publishes only Caddy, on loopback by default.

## Limits and shutdown {#limits}

By default a release host allows 32 documents, 6 per user and 240 page opens or events per user per minute. The per-user limits return `429`; a full instance rejects new documents with `503`.

Idle workers expire after 15 minutes. A subsequent event returns `410`. A frame taking longer than 30 seconds returns `504`. Do not automatically retry actions with unknown outcomes.

On shutdown the host allows 15 seconds for in-flight requests. Replacing the instance discards every in-memory model. Notify users before deploying.
