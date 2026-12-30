# CLI and deployment

Create a project with `hum`. Inside the project folder, use the installed `hum` or the project’s `./hum` launcher.

## Install Hum {#install}

On macOS or Linux (x86-64 or ARM64, including Apple Silicon and WSL2), use a regular user account. This runs the [official installer](https://hardt-llc.github.io/hum/install.sh). Only run scripts from a source you trust.

```sh
curl -qfsS https://hardt-llc.github.io/hum/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
hum --version
hum new --list
```

The installer checks the binary against its built-in SHA-256 before installing `~/.local/bin/hum`. It doesn't use sudo, change shell profiles or install source files. Add the PATH line to your shell profile to keep using `hum` in new terminals. You don't need Python, a compiler or Node.js to create a project. Check the [app requirements](index.html#prerequisites) before running it.

For an offline install, save `install.sh` and your binary from the [same release](https://github.com/Hardt-LLC/hum/releases). Choose `darwin` for macOS or `linux` for Linux, then `arm64` or `amd64` (Intel/AMD). Run `sh install.sh --offline .` in that folder. Add `--verify-only` to check without installing, or `--prefix "$HOME/tools"` to install in `~/tools/bin`.

To update, run `curl -qfsS https://hardt-llc.github.io/hum/install.sh | sh -s -- --upgrade`. This replaces only a matching previous binary, never your projects. If you used the old Python installer, inspect the `hum` symlink and remove only that link before installing. To uninstall the new CLI, remove `hum` and its `.hum.sha256` receipt from the install directory.

## Update an existing project {#upgrade}

Updating the CLI leaves your projects alone. To bring framework fixes into a project, stop its dev server, back it up and run **the installed `hum`**, not `./hum`, inside that folder:

```sh
hum upgrade
```

This previews the files to change. Ask your agent: “Show me the framework update. Keep my app and access rules. Stop if anything conflicts.” If the list looks right, run `hum upgrade --apply`, review the diff and rerun your app checks. For an unconfigured native inbox or counter use `hum test changed --json`.

The command works offline with matching native and hosted projects from alpha.36 onward. It uses the framework inside your installed CLI. It leaves app code, migrations, data, dependencies you installed, CI settings and personalized `AGENTS.md` instructions alone. It does not run your app. If framework edits, missing files or links block the update, compare with a fresh starter and keep your changes. If interrupted, review the `.hum-upgrade` directories and saved `old-*` files with your backup before continuing.

## Verify a starter download {#verify}

Prefer `hum new --triage inbox`. It uses the complete starter inside the verified binary, including the instructions your coding agent will read. No second download is needed.

If you have a separate archive, check it with the CLI from the same build **before** unpacking, opening it with an agent or running any script:

```sh
hum --version
hum verify hum-native-triage.tar.gz
```

Keep the original filename. The command compares the entire archive with the copy inside the CLI and prints the matching version and digest. A mismatch may mean the download changed or came from another build. Stop and create a fresh project with `hum new` instead. Do not trust a checksum supplied by an unknown sender.

## Create a project {#create}

Choose a new folder inside an existing directory. From a Hum checkout, replace `hum new` with `./hum new`. Add `--dry-run` before the destination to see what would be created.

```sh
hum new --server board
cd board
./hum doctor
./hum dev
```

Open `http://127.0.0.1:4317/` and [add a task](native.html#board). Stop with Ctrl+C. On Linux, if restrictive permissions prevent the build container reading your files, generate inside a private parent directory with `(umask 022; hum new --server board)`. Keep credentials outside the project.

- [Browse starters](../index.html#examples) for the command and download that match your app. For a private inbox, use the [current starter and its checked preview](index.html#private); unconfigured native Triage selects this preview on `hum dev`.
- Projects are [native by default](native.html#project); `--native` is still accepted. Use `hum new --hosted` or `hum generate --hosted` for legacy Node recipes. Put `--hosted` first, before starter options or `resource` / `models`. A native listener can run without Node. Use `./hum pack` to export a [Linux executable](native.html#pack) or `./hum release --native` for a [minimal image](native.html#image).
- For [PostgreSQL](postgres.html#configure), put `--hosted` first and add `--postgres` to a `--api`, `--sql`, `--jobs`, `--fieldnotes`, `--oncall` or `--triage` project. Restore the adapter and set `HUM_DATABASE` before starting. Creating the project doesn’t connect to the database.

## Work on a local app {#cli}

Run these commands in the project folder. The default is `app` in a starter. In the framework checkout, `dev`, `watch`, `build`, `check` and `serve` default to the native counter. Use `./hum dev examples/desk` for the hosted checklist. Check the [prerequisites](index.html#prerequisites) before the first build.

`hum doctor --json`
: Ask your agent to run this in the project if `hum dev` won't start. It checks the selected preview or regular build environment without building the app or installing tools. `mode` identifies the target; `code` and `message` explain the first blocker. `next` lists suggested arguments, not a script. Ask before an install (`requiresApproval: true`). An empty list means review the result, not switch builders. Exit 0 with `ok: true` means the prerequisites passed, 1 means blocked, 2 means invalid options. Run the app checks separately.

`./hum doctor`
: Check the tools and actual build mode without pulling an image or connecting to your database. The default Docker build can access the network, read the whole workspace and write to the build cache. Keep secrets outside the project. A manually configured local compiler runs as your user. Use `hum doctor --native` to check a native build environment. To verify a [local compiler kit](native.html#vm), run `hum doctor` with its flag: `--mac-native`, `--mac` or `--vm`.
`./hum preview`
: Start the [private inbox preview](triage.html#preview) with temporary accounts and data. Use `./hum preview --check` to run the nine access and rollback checks without leaving a server running. With the installed CLI, use `hum preview --offline --check` to forbid a build.
`./hum dev [package] [port]`
: Run locally. In an unconfigured counter or inbox, the CLI picks an installed [preview compiler](native.html#vm) or runs the unchanged starter. `hum dev --offline` accepts only the unchanged starter. Triage checks access before opening sign-up. Never substitute an anonymous app for a failed private preview.
`./hum watch [package] [port]`
: With a preview compiler, `dev` and `watch` reload browser pages on save. Each rebuild resets preview data and blocks the old app until checks pass. Regular builds can keep serving the last working version on failure.
`./hum fmt [package] --check`
: Check formatting without changing files. Omit `--check` to format them. Docker builds the formatter once per toolchain cache and verifies it before each run. If verification fails, use a fresh trusted cache; do not run the rejected file.
`./hum check [package]`
: Compile and run the library checks without starting a listener.
`hum check --json`
: Ask your agent to fix a build error in a trusted native project and rerun this command. Exit 1 gives `findings` with the cause, suggested fix and location when known. Exit 2 means the check could not finish. Require exit 0 and `ok: true`. A [preview compiler](native.html#vm) checks app and test code without starting or publishing the app (`stage: verdict`). Regular builds run library tests and save the executable (`stage: test`). Neither checks user permissions.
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

Run `./hum test` in the starter. It builds the app, checks the library and runs the project’s tests when present. Native tests run without Node or npm; in the framework checkout use `./hum test native` for focused native checks. For a hosted server, adapt the [HTTP test](http.html#testing) alongside your routes. For the inbox, `./hum preview --check` tests sample accounts without keeping a server running. Require a successful exit and `ok: true`.

For **native team inboxes**, `./hum pack` and `./hum release` check the staged executable with disposable data before publishing. Custom routes are owner-only unless [separately approved](triage.html#preview-reads). Stop on `access_expanded` and ask the owner about added roles. A [privacy finding](triage.html#access) requires fixing what the caller receives, even on an approved route. [Upgrade older projects](#upgrade) to get the packaging checks; existing CI files stay yours.

Add `--ci` when creating a project, for example `hum new --api --ci records`, to include a GitHub Actions workflow. It checks pushes to `main` and manual runs, not unreviewed pull requests. It does not deploy your app.

## Generate a database app {#generate}

- [One resource](native.html#resource): `hum generate resource tickets title:text priority:integer active:bool --dry-run`. Remove `--dry-run` to create the project.
- [Related models](native.html#models): `hum generate models tracker models.json`. Add `--admin` for [role-protected screens](native.html#models). The native planner needs a build even for a preview.
- [Add fields](native.html#models): from the project’s parent, run `hum generate models tracker next.json --update`. Review the plan before adding `--apply`. This edits files, not the database. For a hosted project, use `hum generate --hosted models` instead; its `--previous` option adopts an unmodified hosted project without a manifest.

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

From a hosted task server starter (`hum new --hosted --server board`), install the adapters you need and run `./hum release app hum-server:local`. From a checkout use `./hum release examples/server hum-server:local`. The image includes the app, host, assets and pinned runtime adapters. The app and host share a container and user ID.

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
