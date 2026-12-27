# CLI and deployment

Create a project, check your changes and run a hosted app on a private network. If you downloaded a starter, skip installation and use the launcher in its folder.

## Install the optional CLI {#install}

Use the installed `hum` command to create projects. Use `./hum` inside a project to work on it. Each project has its own copy of the framework. Installing a new CLI won’t upgrade it.

On macOS or Linux with Python 3.8+, save `install-hum.py` and `hum-cli.tar.gz.sha256` from the [same trusted release](https://github.com/Hardt-LLC/hum/releases/tag/v0.1.0-alpha.32) in a new directory. Inspect the installer before running it. A checksum you calculate from an untrusted archive cannot verify its origin.

```sh
python3 install-hum.py --sha256-file hum-cli.tar.gz.sha256
export PATH="$HOME/.local/bin:$PATH"
hum --version
hum new --list
```

The installer downloads and verifies the release, then installs under `~/.local` without sudo or shell profile changes. To install offline, save `hum-cli.tar.gz` from that release too and add `--archive hum-cli.tar.gz`. Add `--verify-only` to check without installing.

Use `--prefix "$HOME/tools"` for a different prefix. Add its `bin` directory to your PATH. Install directories must belong to you, not be symlinks and not allow group or other users to write. The installer won’t overwrite an existing command or version. To uninstall, inspect `readlink "$HOME/.local/bin/hum"` and remove only the matching link and version directory under `~/.local/share/hum/`.

## Create a project {#create}

Choose a new folder inside an existing directory. From a Hum checkout, replace `hum new` with `./hum new`. Add `--dry-run` before the destination to see what would be created.

```sh
hum new --server board
cd board
./hum doctor
./hum dev
```

Open `http://127.0.0.1:4317/` and [add a task](http.html#start). Stop with Ctrl+C. On Linux, if restrictive permissions prevent the build container reading your files, generate inside a private parent directory with `(umask 022; hum new --server board)`. Keep credentials outside the project.

- [Browse starters](../index.html#examples) for the command and download that match your app. For a private inbox, use the [current starter and its checked preview](index.html#private) instead of `dev`.
- For [native projects](native.html#project), use `--native`. A native listener can run without Node. Use `./hum pack` to export a [Linux executable](native.html#pack) or `./hum release --native` for a [minimal image](native.html#image).
- For [PostgreSQL](postgres.html#configure), add `--postgres` to a hosted `--api`, `--sql`, `--jobs`, `--fieldnotes`, `--oncall` or `--triage` project. Restore the adapter and set `HUM_DATABASE` before starting. Creating the project doesn’t connect to the database.

## Work on a local app {#cli}

Run these commands in the project folder. Most default to `app` in a starter and `examples/desk` in the framework checkout. Check the [prerequisites](index.html#prerequisites) before the first build.

`./hum doctor`
: Check the build tools and optional packages without pulling an image or connecting to your app database. Use `hum doctor --native` to check a native build environment.
`./hum preview`
: Start the [private inbox preview](triage.html#preview) with temporary accounts and data. Only available for hosted Triage and the Hum checkout.
`./hum dev [package] [port]`
: Build and serve locally. Sign-in is off by default. Never use this as a fallback for a failed private preview.
`./hum watch [package] [port]`
: Rebuild on save. After a failed check the last working version can still be running. Fix the error in the terminal and wait for a successful check before refreshing.
`./hum fmt [package] --check`
: Check formatting without changing files. Omit `--check` to format them.
`./hum check [package]`
: Compile and run the library checks without starting a listener.
`./hum build [package]`
: Write the checked executable to `.hum/bin/`. Use only trusted caches from the same toolchain.
`./hum serve [package] [port]`
: Run the last build without recompiling. Use `./hum native` for a [native listener](native.html#start).
`./hum routes [package] --json`
: List [documented operations](openapi.html#export), not every possible route. Omit `--json` for a readable list. Use `./hum openapi` for the OpenAPI document.
`./hum export [package]`
: Create a [static browser app](browser.html#export). Everything you ship is public, including embedded data.

## Check for accidental disclosures {#audit}

Run `./hum audit` while editing. It reads local Rattle source without starting the compiler, app or database. For an agent, use `./hum audit --json`. In a checkout the default is `examples/triage`; pass another package explicitly, for example `./hum audit examples/server --json`.

- **Exit 0:** Check `ok`, `package` and `files`. No matching patterns were found. Still test who can actually read and change the data.
- **Exit 1:** Review each finding’s `code`, `file`, `line`, `message` and `fix`. For example, replace `SELECT *` with the columns the reader needs. If a real key was exposed, have its owner rotate it outside the chat.
- **Exit 2 or no report:** The check did not complete. Fix the reported problem before continuing.

The audit looks for common literal credentials, sensitive logging, request echoes, manual JSON replies and wildcard queries. It also checks [inbox safeguards](triage.html#preview). It reads `.rt` files under the package’s `src` and stops at nested Bazel packages. It can miss indirect uses, other languages, dependencies and configuration.

## Test your changes {#tests}

Run `./hum test` in the starter. It builds the app, checks the library and runs the project’s tests when present. For a server, adapt the [HTTP test](http.html#testing) alongside your routes. For the inbox, `./hum preview --check` tests sample accounts without keeping a server running. Require a successful exit and `ok: true`.

Add `--ci` when creating a project, for example `hum new --api --ci records`, to include a GitHub Actions workflow. It checks pushes to `main` and manual runs, not unreviewed pull requests. It does not deploy your app.

## Generate a database app {#generate}

- [One resource](first-app.html#generate-resource): `hum generate resource tickets title:text priority:integer active:bool --dry-run`. Remove `--dry-run` to create the project.
- [Related models](first-app.html#generate-models): `hum generate models tracker models.json`. Add `--admin` for [role-protected screens](first-app.html#admin) or `--native` for a [native API](native.html#models). The native planner needs a build even for a preview.
- [Add fields](first-app.html#update-models): from the project’s parent, run `hum generate models tracker next.json --update`. Review the plan before adding `--apply`. This edits files, not the database. Use `--previous` only to adopt an unmodified hosted project without a manifest.

## Manage dependencies and data {#dependencies}

`./hum add postgres`
: Install a hosted adapter. Other choices are `identity`, `websocket`, `redis` and `s3`. Keep the manifests under `host/` and restore dependencies with `npm ci --prefix host --ignore-scripts`.
`./hum package search [text]`
: [Find a Rattle library](packages.html#install). Check versions with `./hum package versions NAME` and pin one with `./hum package install NAME VERSION`.
`./hum package status --json`
: Inspect the lock offline. Use `./hum package restore` to restore missing files, then `./hum package verify`. Review changed files separately; restore won’t overwrite them.
`./hum migrate --status`
: Inspect [migrations](sql.html#migrations) for the last built app. Build first, stop a SQLite server and confirm the database path. `--manifest` prints the migration list without opening the database. `--check` exits 2 if changes are pending.
`./hum migrate`
: Apply pending migrations. Back up the database first. For overlapping versions review the [compatible rollout](postgres.html#compatible-rollout); never rewrite applied migrations.

## Package a private app {#release}

> Hum is experimental. Don’t expose it to the public internet or use it for production. [Rattle’s security limitations](https://github.com/anthropics/rattle#security-considerations) still apply. Use a trusted build machine and keep secrets outside the workspace.

From a hosted task server starter, install the adapters you need and run `./hum release app hum-server:local`. From a checkout use `./hum release examples/server hum-server:local`. The image includes the app, host, assets and pinned runtime adapters. The app and host share a container and user ID.

Use x86-64-v3 Linux with Docker Engine 25+ and Compose v2 on the target. Transfer the reviewed image through a trusted registry if needed. Keep one instance per SQLite database. The default server stores its snapshot in `/var/lib/hum/app.sqlite` on `app_data`.

## Set up the private proxy {#proxy}

The supplied Compose configuration exposes only Caddy on `127.0.0.1:8443`. It uses a local certificate authority and HTTP Basic authentication over TLS. Give each user a unique, stable ID. Run this once in Bash, outside the project directory:

```sh
umask 077
HUM_SECRETS_DIR=$(mktemp -d "$HOME/.hum-secrets.XXXXXXXX")
export HUM_SECRETS_DIR
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "${HUM_SECRETS_DIR:?}/proxy"
chmod 0444 "$HUM_SECRETS_DIR/proxy"
caddy=caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
read -rsp 'Password for alice: ' password; printf '\n'
if [[ -n $password ]]; then
  hash=$(printf '%s' "$password" | docker run --rm -i --network none "$caddy" caddy hash-password --algorithm bcrypt) &&
    printf 'alice %s\n' "$hash" > "$HUM_SECRETS_DIR/users"
fi
unset password hash
```

Keep the directory at `0700` and save its path for future deployments. The app needs read access to the mounted `proxy` file, not the `users` file. Add one `ID bcrypt_hash` pair per line. Recreate the proxy after changing users and both services after rotating the shared secret.

For a second sign-in on a hosted HTTP router, run `./hum key alice "$HUM_SECRETS_DIR/keys"` from the project and keep the printed key private. Use `chmod 0444 "$HUM_SECRETS_DIR/keys"` inside the private directory. Use `--keys` on every deployment. Caddy strips the Basic header, so use the [browser sign-in form](state.html#sessions) for the second credential. Signing out of Hum does not sign out of Caddy.

For [local and provider sign-in](identity.html#combined), use `--identity` instead, install the identity adapter before building and set `HUM_AUTH_MODE=local-oidc`. Use a separate persistent `HUM_ACCOUNTS` path. The proxy name must match the sign-in name; the two sources never share permissions by name.

If you replace Caddy, allow only the trusted proxy to reach `app:4317`. Set `HUM_ORIGIN` to one HTTPS origin without a trailing slash. Authenticate every route, preserve `Host` and `Origin`, strip `Authorization` and **overwrite** both headers below. Never accept their values from a client.

- `X-Hum-Proxy`: the 64 lowercase hex digits in `/run/secrets/hum_proxy`. Keep the value out of logs.
- `X-Hum-User`: a stable, case-sensitive account ID of 1–128 ASCII letters, digits or `_.@+-` characters. Check access to individual resources in the app.

## Preview and apply a deployment {#deploy}

From the project directory, export `HUM_SECRETS_DIR` and any settings in your shell. The launcher doesn’t load a project `.env`. Keep a stable `COMPOSE_PROJECT_NAME` per installation. The following example uses only the proxy login. If you configured a second sign-in, include the same `--keys` or `--identity` option on both commands.

```sh
./hum deploy hum-server:local
```

Check the image IDs, proxy settings and storage. A preview starts nothing. The launcher rejects changes to an existing database or sign-in configuration, but cannot recognize a removed container or a new project name. Keep the previous image and back up the database. Startup can apply migrations.

```sh
./hum deploy hum-server:local --apply
docker compose -f deploy/compose.yaml cp proxy:/data/caddy/pki/authorities/local/root.crt "$HUM_SECRETS_DIR/root.crt"
curl --cacert "$HUM_SECRETS_DIR/root.crt" --user alice https://localhost:8443/
```

Applying recreates both services and interrupts local sessions. Verify sign-in and make a test edit. Keep TLS verification on. Protect `caddy_data` because it contains the CA private key. Never use `down --volumes` on an installation you want to keep.

If startup fails, inspect `docker compose -f deploy/compose.yaml logs --tail 30 app` and [restore dependencies](operations.html#recovery). An [app rollback](operations.html#rollback) does not restore data. Verify schema compatibility or restore a backup first.

## Limits and shutdown {#limits}

- `429`: check the user’s request rate (default 240 per minute) and open documents (6 per user).
- `503`: check readiness and capacity. The default limit is 32 live documents or 32 concurrent router requests. Never publish the internal probes.
- `410`: an idle document expired after 15 minutes. Reload to start a new session.
- `504`: the worker did not respond within 30 seconds. Check durable state before retrying a write.

On shutdown the host withdraws readiness and gives active requests 15 seconds to finish. For overlapping replicas, configure [a pre-drain interval](operations.html#rolling-drain). Replacing a single instance still causes downtime and drops in-memory state.
