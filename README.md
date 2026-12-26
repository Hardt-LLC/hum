# Hum

**Hum** is an experimental [Rattle](https://github.com/anthropics/rattle) web framework for people building with coding agents. Describe what the app should do and who can use it. The private inbox starter gives the agent local instructions and checks access before showing a preview.

## Ask for a private team inbox

[Download the starter](https://hardt-llc.github.io/hum/hum-triage.tar.gz), unpack it into a new folder and open that folder in your coding agent. Try this in your own language:

> Read AGENTS.md. Make a private inbox for our team’s support requests. Show me a local preview with sample data. Check that another team can’t read or edit our requests, and tell me what you tested.

In the private inbox starter, [new workspace pages and actions are owner-only by default](https://hardt-llc.github.io/hum/docs/triage.html#access). Tell the agent when to share one: “Let everyone on my team see the monthly report, but keep the download just for me.” Existing shared issues and comments stay shared.

Workspace queries in this starter [automatically use the selected team](https://hardt-llc.github.io/hum/docs/sql.html#row-scope). If you own two inboxes, a report for one won’t count the other’s requests just because the agent forgot a filter.

Hum also [omits common credential and internal fields from JSON responses](https://hardt-llc.github.io/hum/docs/http.html#private-fields). It checks field names, not the contents of notes. Tell the agent exactly what to share: “Show teammates the request number and status. Keep staff notes out of the page, API and downloads.”

The agent runs `./hum doctor` and `./hum preview` in the project. Before building, preview checks for common mistakes such as logging passwords or removing the inbox’s access checks. Open the local link, create a throwaway account and workspace, then add a sample request. Ctrl+C discards the preview. Don’t share passwords, real requests or production credentials. [Setup guide](https://hardt-llc.github.io/hum/docs/index.html#private) · [What the checks cover](https://hardt-llc.github.io/hum/docs/triage.html#preview)

From this checkout, `./hum new --triage ../inbox` creates the same project with [AGENTS.md](AGENTS.md). In that project, `./hum preview --check` rebuilds, checks the running app over HTTP and exits. Require exit code zero and JSON `ok: true`. Check `workspaceReads` and `workspaceWrites` for new routes, even without OpenAPI. The agent supplies [dummy inputs for new writes](https://hardt-llc.github.io/hum/docs/triage.html#preview-writes). Hum checks which team’s rows would change and rolls back each trial. Missing examples or failed checks stop the preview. Other starters and ordinary development commands do not run this gate.

## Build directly in Rattle

Serve HTML and JSON from one `.rt` program, or build a message-driven interface that runs on the server or in a browser tab.

[Try Dispatch](https://hardt-llc.github.io/hum/try/dispatch/) · [Build a server](https://hardt-llc.github.io/hum/docs/http.html) · [From Gin and Axum](https://hardt-llc.github.io/hum/docs/gin.html) · [Explore 14 examples](https://hardt-llc.github.io/hum/#examples) · [Read the guide](https://hardt-llc.github.io/hum/docs/)

```rust
let native = Native::from_args()?;
let memory = native.as_ref().is_some_and(|options| !options.is_stored());
let mut app = Router::new(Board::new(memory));
app.read("/", home);
app.post("/tasks", submit);
app.post("/tasks/:id", set_status);
app.group("/api/tasks", |tasks| {
    tasks.read("/", list);
    tasks.post("/", create);
    tasks.read("/:id", read);
    tasks.patch("/:id", update);
    tasks.delete("/:id", remove);
});
app.openapi("Release tasks", "1.0", operations(native.is_none()));
match native {
    Some(native) => native.stylesheet(include_str!("app.css")).serve_stored(app),
    None => app.run_stored(),
}
```

In the [task server](examples/server/src/main.rt), the HTML form and JSON API share a `Board` and the same input types. Read handlers borrow `&Board`; writes take `&mut Board`. The default Node host handles sockets, credentials and SQLite commits. In [native mode](https://hardt-llc.github.io/hum/docs/native.html#board), Rattle itself serves the site, stylesheet, API and reference over HTTP, with in-memory state or an optional [durable snapshot](https://hardt-llc.github.io/hum/docs/native.html#store). Neither mode needs client JavaScript.

> **Experimental.** [Rattle's authors advise against production use](https://github.com/anthropics/rattle#security-considerations) because of known issues in Rattle and AnTT. Keep the Hum server private, with trusted users, code and build caches. A browser export is public code and data, not a place for credentials or access control. Hum is independent of Anthropic.

## Serve a website and API

**Run a service on Linux.** The [Linux bundle](https://hardt-llc.github.io/hum/docs/platform.html#run) includes On-call, [Roster](https://hardt-llc.github.io/hum/docs/roster.html) and nine native starters. The Rattle executable can [manage accounts](https://hardt-llc.github.io/hum/docs/platform.html#app-accounts), inspect routes, migrate and serve a private PostgreSQL database without a CLI, Node or Docker. Run a separate helper for [verified PostgreSQL TLS and SCRAM](https://hardt-llc.github.io/hum/docs/platform.html#pg-bridge) or [SQLite](https://hardt-llc.github.io/hum/docs/platform.html#sqlite-driver). The Go CLI also handles SQLite supervision, [offline recovery](https://hardt-llc.github.io/hum/docs/platform.html#backup) and checked rebuilds. The optional gateway adds [browser accounts and OpenID Connect](https://hardt-llc.github.io/hum/docs/platform.html#invite), [private attachments](https://hardt-llc.github.io/hum/docs/platform.html#files), TLS and [listener failover](https://hardt-llc.github.io/hum/docs/platform.html#failover).

**Run the demo without building.** On x86-64-v3 Linux, [verify and unpack the task board](https://hardt-llc.github.io/hum/docs/native.html#prebuilt) and run `./app serve 4317`. The executable serves HTML, CSS and JSON on loopback without Node, Docker or a database. [Keep changes across restarts](https://hardt-llc.github.io/hum/docs/platform.html#local-storage) with a private directory. With an alpha.29 or newer board, stop the listener to [back up, check or restore its snapshot](https://hardt-llc.github.io/hum/docs/state.html#native-recovery) using the executable alone. To ship your own build, [run project tests and pack the executable](https://hardt-llc.github.io/hum/docs/platform.html#pack) with its licenses.

**Build your own app without Node.js or npm.** Use Bash, `tar` and Docker Engine 28+ with `linux/amd64`, AVX2 and at least 8 GiB of memory on your build machine. The first build downloads the pinned toolchain and Bazel dependencies. Or [download the native board source](https://hardt-llc.github.io/hum/hum-native-server.tar.gz) and start at `./hum doctor` in the unpacked directory.

```sh
git clone https://github.com/Hardt-LLC/hum.git
./hum/hum new --native --server board
cd board
./hum doctor
./hum dev
```

Use the [installed generator](https://hardt-llc.github.io/hum/docs/deployment.html#install) with `hum new --native --server board` for the same project. `--native` alone creates a counter. Add `--ci` for GitHub Actions checks. Run `./hum watch` to rebuild on save. A trusted [local Rattle toolchain](https://hardt-llc.github.io/hum/docs/native.html#local-rattle) on x86-64 Linux can build the server without Docker.

- **SQL:** add `--api` for versioned records, `--sql` for Dispatch, `--oncall` for the [incident desk](https://hardt-llc.github.io/hum/docs/gin.html#native) or `--triage` for a [private team inbox](https://hardt-llc.github.io/hum/docs/triage.html#native). Choose [SQLite](https://hardt-llc.github.io/hum/docs/native.html#sqlite) via a separate compiled companion or PostgreSQL directly from Rattle. Triage requires machine keys.
- **Generate your own API:** `hum generate resource tickets title:text priority:integer active:bool --native` creates a [typed model, migrations, CRUD routes and OpenAPI](https://hardt-llc.github.io/hum/docs/native.html#resource). Inspect pending steps with `./hum migrate --status` after building and selecting a database.
- **Related records:** `hum generate models office models.json --native --admin` creates [typed joins, database constraints and a form-based dashboard](https://hardt-llc.github.io/hum/docs/native.html#models). Preview additions with `--native --update --plan-json` before editing source or running migrations.
- **Organizations:** `hum new --native --roster directory` creates a [private service directory](examples/roster) with membership reviews, tenant-scoped service edits and transactional audit history.
- **Access:** [manage native accounts](https://hardt-llc.github.io/hum/docs/native.html#accounts) with `./hum account`. Set `HUM_NATIVE_SESSION_DIR` to retain short-lived sessions and revocations across restarts.
- **Background work and files:** run [SQL jobs](https://hardt-llc.github.io/hum/docs/jobs.html#native) with `hum new --native --jobs reports`. The counter includes [operator-only file routes](https://hardt-llc.github.io/hum/docs/native.html#objects) backed by a private mounted directory.
- **Live updates:** use `hum new --native --relay room` for [WebSocket and server-sent events](https://hardt-llc.github.io/hum/docs/streams.html#native-relay). The room includes its own browser client.

**Hosted alternative:** omit `--native` for the hosted account system, live visits, distributed Redis jobs and the hosted package manager. Use Node 24.16+ LTS or 26.1+ for these projects, individual browser exports and the full framework test suite.

For a [shared incident desk](https://hardt-llc.github.io/hum/docs/gin.html#start), run `hum new --oncall incidents` or [download the starter](https://hardt-llc.github.io/hum/hum-oncall.tar.gz). The browser and API share a transaction that changes the report and appends a timeline entry. Try acknowledging the same revision in two tabs. A stale action gets `409`. Both this example and the [task server](https://hardt-llc.github.io/hum/hum-server.tar.gz) support optional [region visits](https://hardt-llc.github.io/hum/docs/views.html#visits) with `HUM_VISITS=1 ./hum dev`. A live region can [preserve selected unsent fields](https://hardt-llc.github.io/hum/docs/views.html#live-drafts) while the server updates the surrounding rows.

[Try the JSON API in your browser](https://hardt-llc.github.io/hum/try/dispatch/). Choose a route, edit the JSON and inspect the response. Try a two-note update with a missing ID, then check the stored rows after rollback. The demo runs the compiled Rattle app with a private SQLite database in your tab. No installation or sign-in.

Open [127.0.0.1:4317](http://127.0.0.1:4317/). In a second terminal, add a task and mark it complete on a fresh server:

```sh
base=http://127.0.0.1:4317
curl -i --json '{"title":"Check the links"}' "$base/api/tasks"
curl -i -X PATCH --json '{"done":true}' "$base/api/tasks/3"
curl -i "$base/api/tasks?state=done"
```

Refresh the page to see the change. The native board resets on restart unless you opt into [a private snapshot](https://hardt-llc.github.io/hum/docs/native.html#store). Stop the server, run `./hum test`, then `./hum pack`. Transfer `.hum/dist/app-linux-amd64.tar.gz` to a trusted x86-64-v3 Linux machine, unpack it and run `./app --hum-local 4317 2`. This [loopback server](https://hardt-llc.github.io/hum/docs/native.html#pack) needs neither Docker nor the compiler at runtime. It is anonymous unless you configure [machine keys](https://hardt-llc.github.io/hum/docs/native.html#keys). It does not terminate TLS.

The **hosted** `--server` starter instead saves a snapshot in `.hum/data/app.sqlite`. Its `./hum test` exercises the form and API with an [isolated HTTP test client](https://hardt-llc.github.io/hum/docs/http.html#testing). Edit `tests/board.test.mjs` alongside the routes. Never point a native snapshot at that SQLite database.

Open [the API reference](http://127.0.0.1:4317/docs) or fetch [the OpenAPI 3.1 document](http://127.0.0.1:4317/openapi.json). Hum takes paths and methods from the router. `#[derive(ApiInput)]` generates the request binder and schema; `#[derive(ApiObject)]` generates the JSON encoder and schema. [Operations](https://hardt-llc.github.io/hum/docs/openapi.html) associate those schemas with each route, status and media type.

Use [`api_routes!`](https://hardt-llc.github.io/hum/docs/http.html#api-route) to declare a resource path and key once. The router and OpenAPI share the bindings, response schemas and `ApiFault` status and message. `no_content` returns a schema-free `204`. See [On-call](examples/oncall/src/main.rt) for a router shared with HTML forms. For a generated project, `hum generate models PROJECT next.json --update --check` detects pending changes without applying them; `--plan-json` prints the [file and migration plan](https://hardt-llc.github.io/hum/docs/first-app.html#update-models).

Filter `/docs` by method and path, or bookmark an operation. Browsing a write operation never sends the write. Run `./hum routes` to list the published operations, `./hum routes --json` to inspect them in a script, and `./hum openapi > board.json` to export the contract without starting a listener or opening a database.

Run [`./hum audit`](https://hardt-llc.github.io/hum/docs/index.html#audit) during edits for source locations and fixes without a build. Agents can use `./hum audit --json` (exit 0: no findings, 1: review findings, 2: incomplete). It checks local Rattle source, not runtime permissions. In this checkout it defaults to Triage; pass a package such as `./hum audit examples/server` for another app.

Use `./hum check` for the compiler verdict, source locations and library tests, `./hum fmt` to format the app, and `./hum fmt --check` to check formatting without writing. `./hum watch` keeps serving the last checked app and assets during a broken build.

Use `hum new --list` to see every starter. Preview a project with `hum new --native --dry-run listener` or create it without `--dry-run`. The [native starter](https://hardt-llc.github.io/hum/hum-native.tar.gz) serves HTTP directly from Rattle. For SQL starters, `--postgres` writes pinned adapter manifests without running npm or connecting to a server. Use `./hum package status --json` to [check local dependencies](https://hardt-llc.github.io/hum/docs/packages.html#restore) before building.

### State, inputs and access

- **Storage.** `run()` keeps state in memory. With [`run_stored()`](https://hardt-llc.github.io/hum/docs/state.html#snapshot), implement `Snapshot` for one small model. The host commits changes before replying. A failed write rolls back the model, not external side effects. The compact JSON snapshot must fit in 64 KiB. This is not a general-purpose SQL API.
- **Concurrency.** Snapshot writes run in order on one worker. Start with `HUM_READERS=2 ./hum serve` for two extra read workers on a stored router. A read started after a write succeeds sees that change or a later commit. Overlapping reads can see the previous snapshot.
- **Validation.** Implement `Bind` once and call `req.bind_json::<NewTask>()` or `req.bind_form::<NewTask>()`. [Validate one source at a time](https://hardt-llc.github.io/hum/docs/http.html#binding), including parameters and query fields. A title can borrow from the request until you decide to store it.
- **Permissions.** An authenticated account is not an authorization policy. The example shares all tasks. Use [groups, guards and middleware](https://hardt-llc.github.io/hum/docs/http.html#guards) to enforce access before a handler runs.

For the native board, use [machine keys](https://hardt-llc.github.io/hum/docs/native.html#keys) or enable [script-free browser login](https://hardt-llc.github.io/hum/docs/native.html#login) with those keys on a trusted host. To require browser sign-in on the **hosted** board, stop the starter, issue a key outside the project and restart:

```sh
keys=$(mktemp -d)/accounts
./hum key alice "$keys"
HUM_KEYS="$keys" ./hum serve
```

Save the printed key. The file contains only account IDs and key digests. Visit the local address for a sign-in form, or use a Bearer key for API calls. [State and access](https://hardt-llc.github.io/hum/docs/state.html) covers the dedicated browser hostname, session lifetime, revocation and database backups. The [server starter](https://hardt-llc.github.io/hum/hum-server.tar.gz) requires a server, not a static host.

### Generate a resource API

With the [installed CLI](https://hardt-llc.github.io/hum/docs/deployment.html#install), create an independent project in a new directory:

```sh
hum generate resource tickets title:text priority:integer active:bool --ci --dry-run
hum generate resource tickets title:text priority:integer active:bool --ci
cd tickets
./hum test
./hum openapi > openapi.json
./hum watch
```

[Create and edit tickets](https://hardt-llc.github.io/hum/docs/first-app.html#generate-resource) over HTTP. The generated code includes a SQL migration, typed validation, cursor pagination and revision checks. Concurrent edits to the same revision cannot both succeed. The generated app has no sign-in policy by default. Before sharing it, [protect routes](https://hardt-llc.github.io/hum/docs/identity.html) with `Router::require` and check provider settings offline with `./hum identity check /private/identity.json --origin https://app.example`.

### Generate related models

Start with two collections in a new project. Declare `projects` first so `tasks` can reference it. The commands below use the hosted generator. For a Node-free project use the same schema with `hum generate models tracker models.json --native`, then follow the [native migration workflow](https://hardt-llc.github.io/hum/docs/native.html#models).

```sh
cat > models.json <<'JSON'
{"models":[
  {"name":"projects","fields":["title:text"]},
  {"name":"tasks","fields":["title:text","done:bool","project_id:ref:projects"]}
]}
JSON
hum generate models tracker models.json --ci
cd tracker
./hum test
./hum watch
```

Create a project, add a task, then request `GET /tasks?project_id=1`. A missing parent or an attempt to delete a project with tasks returns `409`. The [generated service](https://hardt-llc.github.io/hum/docs/first-app.html#generate-models) includes typed models, migrations, foreign keys, indexes, OpenAPI and HTTP tests. Edit [`app/src/custom_api.rt`](https://hardt-llc.github.io/hum/docs/first-app.html#custom-api) to add your own handlers and documentation. Try `GET /_custom/count` first. Model updates leave this file alone.

For [an admin site](https://hardt-llc.github.io/hum/docs/first-app.html#admin) on the same schema, start from the directory containing `models.json`:

```sh
hum generate models office models.json --admin --ci
cd office && ./hum test
keys=$(mktemp -d)/keys
./hum key operator "$keys" --roles admin
HUM_KEYS="$keys" ./hum watch
```

Sign in at [the session host](http://hum-4317.localhost:4317/) with the printed key. Dashboard and data routes require `admin` by default. [Choose a role and screen per model](https://hardt-llc.github.io/hum/docs/first-app.html#admin), then customize `app/src/admin_layout.rt` and `app/app.css`. Filter, search and sort the list without JavaScript. Delete up to 16 selected rows in one transaction; a stale revision cancels the entire selection. For JSON, try `/tasks/_query/rows?eq_done=false&sort=title`. For a compound index, add `"indexes":[["project_id","done","title"]]` to the tasks model.

Use [relationship search](https://hardt-llc.github.io/hum/docs/sql.html#related-search) to combine a parent’s title, child text and exact fields in one query. For example, `GET /tasks/_query/related/project_id?parent_q=Warehouse&q=stock&eq_done=false` lists unfinished stock tasks for matching projects. An operator needs both model roles. **Import / export** copies field values in bounded JSON batches. A missing parent or invalid value cancels the entire import.

To [add a field or a related table](https://hardt-llc.github.io/hum/docs/first-app.html#update-models), save the complete desired schema as `next.json` alongside `models.json`. Supply a typed default for each new scalar on an existing table. With the watcher stopped, run these from the parent of `tracker/`:

```sh
hum generate models tracker next.json --update         # Inspect the plan
hum generate models tracker next.json --update --apply # Write files only
cd tracker
./hum test && ./hum migrate --status
```

Hum compares the generated files, not a live database. It refuses destructive changes and edited generated files. Back up the database and review the pending SQL before running `./hum migrate`.

To initialize a new `caption:text` field from the title on each existing project, include both `"defaults":{"caption":"Untitled"}` and `"backfill":{"caption":"title"}` on that model. The migration copies each value once; it does not keep the two fields in sync.

### Build a versioned JSON API

```sh
./hum new --api --ci ../records
cd ../records
./hum test
./hum dev
```

In another terminal, create a record and try two updates based on the same revision:

```sh
url=http://127.0.0.1:4317/records/cover
curl -i --json '{"body":"Draft"}' "$url"
curl -i -X PUT --json '{"body":"Saved","revision":1}' "$url"
curl -i -X PUT --json '{"body":"Stale","revision":1}' "$url"
```

The first edit advances the revision. The second returns `409` without replacing the saved text. [The starter](https://hardt-llc.github.io/hum/hum-api.tar.gz) includes a [reusable route package](lib/hum_records/src/lib.rt), [HTTP tests](tests/records.test.mjs) and an [entry point](examples/api/src/main.rt) that mounts it under `/records`. Use `try_read` and `try_post` to propagate errors with `?`, `bind_body` for a shared JSON/form input and `guarded_group` to apply access checks before a whole group. See [routing and middleware](https://hardt-llc.github.io/hum/docs/http.html#guards).

The records API registers `app.put("/:key", typed!(replace; path, json))`. The handler gets a validated key and edit, not a request to parse. Missing fields and unknown keys fail before any database call. Use [scoped middleware](https://hardt-llc.github.io/hum/docs/http.html#context) to validate once and share values through `req.context()` without changing the authenticated identity.

Run `./hum package search` in a hosted starter to find the bundled records, CSV, selection and pagination libraries. [Install an exact version](https://hardt-llc.github.io/hum/docs/packages.html) with `./hum package install hum_selection 0.1.0` or pin a GitHub commit or local snapshot. [Catalog](examples/catalog) uses one brand-scoped query to return selected items in request order and keyset pagination to resume inventory after a deleted row. Builds check the installed sources against `hum-packages.lock` offline.

Records, Dispatch and generated APIs can [serve PostgreSQL directly from Rattle](https://hardt-llc.github.io/hum/docs/native.html#postgres). Use a private Unix socket or [loopback TCP in a disposable database container](https://hardt-llc.github.io/hum/docs/native.html#postgres-tcp). Each worker has its own session by default. Set `HUM_NATIVE_WORKERS=8 HUM_NATIVE_PG_POOL=3 HUM_NATIVE_PG_READERS=2` to [reserve two sessions for reads and one for writes](https://hardt-llc.github.io/hum/docs/native.html#readers). Add `HUM_NATIVE_PG_BURST=1` to let a second writer use [one of those read sessions](https://hardt-llc.github.io/hum/docs/native.html#burst) without changing the total. Compare [throughput and latency](https://hardt-llc.github.io/hum/docs/benchmark.html#native-sql) with the same database connection budget as Gin and Axum. For remote databases, the optional [TLS connector](https://hardt-llc.github.io/hum/docs/postgres.html#native-tls) uses verified TLS and channel-bound SCRAM outside the Rattle process. This does not add HTTP authentication. Choose the Node host for account registration, uploads and jobs.

[Route middleware](https://hardt-llc.github.io/hum/docs/http.html#service-layers) can combine a role policy, per-user limits and a redacted audit callback. Only opt public, path-only representations into `cached_read`. Authorization and quotas still run on hits. Native threads share a limiter; separate hosted workers and replicas do not.

Use `group_with(prefix, configure, register)` to mount a reusable route module with its own policy and error handling. The records example registers an `on_error` hook that logs a request ID and status on server errors, without logging SQL or submitted data. `Json::bind` reuses the same validators for nested objects.

### Build a SQL app

[Dispatch](examples/dispatch/src/main.rt) is a shift handoff log. Add a note in a browser, resolve it through the API, then reload the page to see the change. [Try it in one tab](https://hardt-llc.github.io/hum/try/dispatch/) or [download the SQL starter](https://hardt-llc.github.io/hum/hum-sql.tar.gz). The demo runs the same Rattle executable with a private, disposable SQLite database. A shared server needs no client JavaScript.

```sh
./hum new --sql ../shift
cd ../shift
./hum doctor
./hum build
./hum migrate
./hum serve
```

Inspect the last built app with `./hum migrate --status`. Use `./hum migrate --check` in CI: it exits 2 for pending steps and 1 for an invalid or unreadable history. Neither command applies changes. Plain `./hum migrate` and server startup apply the pending suffix. The standalone project defaults to `.hum/data/app.sqlite`. To use [PostgreSQL](https://hardt-llc.github.io/hum/docs/postgres.html), run `./hum add postgres` and set `HUM_DATABASE` to the connection URL of a separate empty database before migrating and serving. No data is copied between engines.

The [walkthrough](https://hardt-llc.github.io/hum/docs/dispatch-app.html) covers reusable `Component` and `Layout` implementations, validation and per-row permissions. `./hum add identity` installs the [OpenID Connect and JWT adapters](https://hardt-llc.github.io/hum/docs/identity.html). An issuer identifies the user; the operator assigns local roles. For WebSockets, use `./hum add websocket`. Commit the generated manifest and lock under `host/`, not `node_modules`. Use `npm ci --prefix host --ignore-scripts` to restore installed adapters.

On PostgreSQL, `HUM_READERS=2 ./hum serve` runs two [parallel readers](https://hardt-llc.github.io/hum/docs/postgres.html#pool) and a writer on three connections. Only identical reads inside one read-only transaction share cached rows. The [typed SQL builder](https://hardt-llc.github.io/hum/docs/sql.html#queries) binds runtime values and requires a predicate on updates and deletes. `run_schema` accepts generated table definitions and existing migration history together.

Use [`execute_batch`](https://hardt-llc.github.io/hum/docs/sql.html#pipeline) to send up to 16 bound mutations together. Each returns a separate count. [Dispatch](examples/dispatch/src/main.rt) uses it to insert a handoff and advance the sequence in one exchange on SQLite, hosted PostgreSQL or native PostgreSQL. Commit still waits for the application response and database acknowledgement.

For independent PostgreSQL writes, set `HUM_WRITERS=4` to run four writers instead of one. Confirmed serialization conflicts, deadlocks and lock timeouts return `409` without replay. A lost connection during commit has an unknown outcome: check the stored state before resubmitting.

Use [`Relation::through`](https://hardt-llc.github.io/hum/docs/sql.html#through) for a many-to-many list that never splits a parent across pages. The [catalog](examples/catalog/src/main.rt) also shows how a failed `Database::transaction` closure rolls back the request, even if the handler catches the error.

### Run a team inbox

```sh
./hum new --triage --ci ../inbox
cd ../inbox
./hum test
HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Open [the session host](http://hum-4317.localhost:4317/), create a workspace and invite a second account. Sign in separately to accept the invitation. Narrow the inbox by title, status and assignment. Share the filtered URL: “Assigned to me” follows the viewer, not the sender. On the [workspace admin page](https://hardt-llc.github.io/hum/docs/triage.html#admin), grant or revoke admin access, check reserved seats and see who changed a role. Only the owner can delegate. [Triage](https://hardt-llc.github.io/hum/docs/triage.html) uses the same membership and revision checks for HTML forms and JSON requests. Changes and their history entries commit together. [Download the starter](https://hardt-llc.github.io/hum/hum-triage.tar.gz) or [read the source](examples/triage/src/main.rt).

In [Workspace billing](https://hardt-llc.github.io/hum/docs/triage.html#billing), record a payment authorization, then use **Paid Team activation** to record an external 2,500-cent capture and move from Starter to Team in one revision. Monthly usage carries over. Owners can still change plans manually. Hum checks amounts and records external references; it does not charge a card or contact a payment processor.

### Publish a journal

```sh
./hum new --fieldnotes ../journal
cd ../journal
mkdir -p -m 700 .hum/uploads
HUM_UPLOAD_DIR="$PWD/.hum/uploads" HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Open [the dedicated session host](http://hum-4317.localhost:4317/), create an account and save a draft. [Fieldnotes](https://hardt-llc.github.io/hum/docs/fieldnotes.html) serves HTML and JSON from [the same program](examples/fieldnotes/src/main.rt). Writers can find, edit and publish their own drafts. Two competing edits cannot both advance a revision. The losing form keeps its submitted copy. Attach a PNG to a draft, publish it and leave a comment from another account. A [moderator](https://hardt-llc.github.io/hum/docs/fieldnotes.html#community) can review drafts and remove comments at `/admin`. Back up the account store, application database and private uploads together. Without an authentication source, local visitors can only read published posts.

Set `HUM_MAIL_DIR` to a separate private outbox to require [email verification and enable password recovery](https://hardt-llc.github.io/hum/docs/identity.html#local-mail). Hum writes `.eml` files; you supply the relay. Back up the account file before the first upgrade. To offer [local and provider sign-in together](https://hardt-llc.github.io/hum/docs/identity.html#combined), install `./hum add identity` and set `HUM_AUTH_MODE=local-oidc` with both `HUM_ACCOUNTS` and `HUM_IDENTITY`. Provider roles, drafts and recovery mailboxes stay separate even when usernames match.

### Run a live room

```bash
./hum new --relay ../team-wire
cd ../team-wire
./hum add websocket
HUM_PAGE_SCRIPT="$PWD/app/app.js" ./hum dev
```

Open [the room](http://127.0.0.1:4317/) in two tabs. Post a decision, pause one tab and reconnect. [Relay](https://hardt-llc.github.io/hum/docs/streams.html#relay) recovers the newest 24 messages without resending an uncertain write. With scripts disabled you can still read the server-rendered history.

### Choose a service example

From the framework checkout, run one example at a time on port 4317:

```sh
./hum dev examples/ledger
```

The [ledger](examples/ledger/src/main.rt) starts with 10,000 cents. `curl --json '{"memo":"Paper","cents":750}' http://127.0.0.1:4317/entries` records a purchase. A second purchase over the balance returns `409` and rolls back the new entry. [Refund an expense](https://hardt-llc.github.io/hum/docs/state.html#refunds) by posting a quote from `GET /entries/:id` to `POST /entries/:id/refunds`. A stale balance rolls back the entire operation. Use [SQL routers](https://hardt-llc.github.io/hum/docs/sql.html) for tables, migrations and bound statements, and keep their database separate from the snapshot file.

Run `./hum dev examples/catalog` to [import a shipment](https://hardt-llc.github.io/hum/docs/sql.html#batches) in one bound statement. The [catalog](examples/catalog/src/main.rt) uses [declared models](https://hardt-llc.github.io/hum/docs/sql.html#models). `GET /brands/items` pages brands before joining [their collections](https://hardt-llc.github.io/hum/docs/sql.html#collections), including brands without items, in one query. The original schema upgrades through additive column and index migrations. With `HUM_LOG=1`, [request logs](https://hardt-llc.github.io/hum/docs/operations.html#timing) distinguish queue, worker, SQL and commit or rollback time without recording the statement or bindings.

```sh
npm ci --ignore-scripts           # WebSockets need ws; plain HTTP and SSE do not
mkdir -p .hum/uploads .hum/public
HUM_UPLOAD_DIR=.hum/uploads HUM_STATIC_DIR=.hum/public HUM_LOG=1 HUM_METRICS=1 ./hum dev examples/gateway
```

The [gateway](examples/gateway/src/main.rt) serves a [file upload form](https://hardt-llc.github.io/hum/docs/files.html) at `/`, attachments at `/files/:id` and operator-selected files under `/static/`. Subscribe to `/events` with SSE or use `/socket` for [WebSocket messages](https://hardt-llc.github.io/hum/docs/streams.html). Only an accepted write can publish to a channel. Configure [origins and request budgets](https://hardt-llc.github.io/hum/docs/security.html) and match the `X-Request-ID` response header to [JSON logs](https://hardt-llc.github.io/hum/docs/operations.html). `/_hum/metrics` is off by default; when enabled it is visible to every caller admitted by the host.

For shared uploads, run `./hum add s3` and set `HUM_S3` to an absolute path to a [private bucket configuration](https://hardt-llc.github.io/hum/docs/files.html#s3) instead of setting `HUM_UPLOAD_DIR`. Keep the bucket private. Application routes still decide who can download each object.

Run `./hum dev examples/jobs` to [queue reports and schedule recurring work](https://hardt-llc.github.io/hum/docs/jobs.html). Submitting work commits with the request. The handler's SQL and the completion marker commit together. Interrupted attempts count against the retry limit; external effects still need idempotency.

To sign in on one replica and sign out on another, use `./hum add redis` and configure [shared sessions](https://hardt-llc.github.io/hum/docs/redis.html). A PostgreSQL job app can also use Redis to transfer an attempt between a producer and a consumer. PostgreSQL, not Redis, holds the payload and completion record.

To try the [experimental native listener](https://hardt-llc.github.io/hum/docs/native.html) without Node, run `./hum build examples/native` and `HUM_NATIVE_WORKERS=4 ./hum native` with Docker Engine 28+. Up to eight threads share the counter and a limit of 64 sockets. It is anonymous by default. Set [`HUM_NATIVE_KEYS`](https://hardt-llc.github.io/hum/docs/native.html#keys) to require a bearer key per request. Unlike hosted key files, this private file contains live credentials. Keep the port on loopback: the listener does not terminate TLS. The [benchmarks](https://hardt-llc.github.io/hum/docs/benchmark.html) compare this counter separately from hosted PostgreSQL CRUD, JSON lists and HTML rendering with Gin and Axum.

With keys enabled, set `HUM_NATIVE_SESSION_TTL=120` for [revocable two-minute bearer sessions](https://hardt-llc.github.io/hum/docs/native.html#native-sessions) or `HUM_NATIVE_RATE_LIMIT=60` for a per-minute quota shared by the key and its sessions. The [authenticated PostgreSQL comparison](https://hardt-llc.github.io/hum/docs/benchmark.html#authenticated) uses the same TLS and SCRAM connector for all four deployments.

Package just the Rattle server and notices with `./hum release --native examples/native hum-counter:native`. The [standalone image](https://hardt-llc.github.io/hum/docs/native.html#image) requires keys by default. Use the issuing key to revoke its handles with `DELETE /_hum/native/sessions`. On a private PostgreSQL listener, [opt into request timings](https://hardt-llc.github.io/hum/docs/native.html#timing) to distinguish acquiring a session from executing statements and committing. For the hosted path, [rehearse a database crash and a change of hosts](https://hardt-llc.github.io/hum/docs/operations.html#postgres-drill) with disposable data.

## Build an interactive app

[Open task 2](https://hardt-llc.github.io/hum/try/desk/#/tasks/2). Edit the title, save it, click **All**, then press Back. Your edit is still there. The inspector shows which messages reached the model. This works even if you disconnect after the first render. The link identifies a view, not a saved copy of your list.

Consider a delete button:

```rust
ui.button(Msg::Remove(task.id)).text("Delete");
```

What if a different row now occupies the same slot? Each event carries a revision, slot and kind. Hum's [event resolver](lib/hum/src/dispatch.rt) rejects a stale revision before looking up the message. The [dispatch contract](https://hardt-llc.github.io/hum/docs/dispatch.html) states exactly when a lookup must succeed or fail.

Start with a [counter project](https://hardt-llc.github.io/hum/hum-starter.tar.gz) or generate one from the checkout:

```sh
git clone https://github.com/Hardt-LLC/hum.git
./hum/hum new score
cd score
./hum watch
```

Open [127.0.0.1:4317](http://127.0.0.1:4317/). Edit `app/src/main.rt` to [make a click worth two points](https://hardt-llc.github.io/hum/docs/first-app.html#score). Save, wait for `Checked app`, then refresh. The generated directory is independent of the checkout. The starter download contains the same files.

### Publish static files

```sh
./hum export
python3 -m http.server 8080 --bind 127.0.0.1 --directory .hum/export/app
```

Preview on [127.0.0.1:8080](http://127.0.0.1:8080/) or publish the contents of `.hum/export/app/` to a static host. No app server is needed. The export includes the original x86-64 Linux binary, a dedicated Web Worker and [elf-in-browser](web/elf-license.txt), an x86 emulator written in Rust and compiled to WebAssembly. The CLI verifies the [pinned SHA-256](web/emulator.json) of the bundled emulator before publishing it. No emulator download or warm cache is required.

Use this for small, self-contained apps. Each tab starts a new model. The worker reserves 320 MiB of guest memory, and not all Linux programs run. See [browser requirements and limits](https://hardt-llc.github.io/hum/docs/browser.html#limits).

## Overview and docs

The overview and developer guide are a [Hum app](site/src/main.rt). [GitHub Pages](https://hardt-llc.github.io/hum/) serves a static export, rebuilt by [GitHub Actions](https://github.com/Hardt-LLC/hum/actions/workflows/pages.yml) on each push to `main`.

When a merge exactly matches a fully tested pull request from this repository, `main` rebuilds and tests the site, demos and downloads without repeating the entire suite. It never publishes a pull request’s artifacts. If the match cannot be verified, the full checks run unless the changes themselves qualify for the targeted checks below. To run the full suite and produce the Linux board and CLI archives for a release, select **Run workflow** on `main`.

To run the live app at [127.0.0.1:4321](http://127.0.0.1:4321/), use `./hum dev site` (or `npm run docs`) with the prerequisites below. Use `./hum dev site 4322` to change the port. To restart without recompiling, run `./hum serve site`.

Try the **Update** tab or press `/` in the guide and search for `reset_on_submit`. The browser sends a Hum event, and Rattle updates the model and renders the next frame. The [guide component](site/src/docs.rt) reads [Markdown chapters](site/src/book/) embedded at compile time. [The counter listing](site/src/counter.txt) links to the actual example source. Rebuild after editing either one.

From the checkout, run `./hum export site` with Go 1.20+ and the Rattle build tools. Rattle renders the pages. The [publisher](site/publisher) uses the Go standard library to package the guide, three demos, source and starter downloads without Node or npm. The first export fetches the pinned browser SQLite distribution over HTTPS for Dispatch. Publish only `.hum/site/` on a static host with directory indexes enabled. A small script switches pre-rendered panels and filters the search index. Only the demos load the emulator.

For a private instance with live events, `./hum release site hum-site:local` packages the site worker, routes, assets and source archive. Set `HUM_IMAGE=hum-site:local` and follow [Run on a private network](#run-on-a-private-network). For a public site, use the static export instead.

## Run the examples

From the framework checkout, not the starter:

```sh
./hum dev examples/server        # Shared website and JSON API at http://127.0.0.1:4317
./hum dev                         # Interactive checklist on the same default port, run separately
./hum dev examples/counter 4318   # A smaller example on a second port
```

`./hum dev` builds and serves the app. To run those steps separately:

```sh
./hum build examples/desk
./hum serve examples/desk
```

For automatic rebuilds, use `./hum watch examples/desk` or `./hum watch examples/counter 4318`. A failed or superseded check leaves the last published binary in place. Refresh after a successful check to use the new binary. Editing a hosted `app.css` needs only a refresh unless the app embeds files, as the native board does. Changing the CLI, adding or removing `app.css`, or rebuilding the guide with `./hum watch site` restarts the server. Stop with Ctrl+C.

Watch covers the selected package, local libraries under `lib/`, the launcher and root Bazel settings. It doesn't discover arbitrary external dependencies. Binaries live in `.hum/bin/`. Bazel uses the `hum-bazel-3237c14` Docker volume unless you set `HUM_BAZEL_CACHE`.

To reuse checked build steps across fresh workspaces, run `HUM_BAZEL_ACTION_CACHE=hum-actions ./hum test` with a separate Docker volume. With `HUM_LOCAL_RATTLE`, use an absolute directory instead. Bazel matches actions by their inputs and runs the tests again. Use only caches from trusted builds with the same toolchain. The optional cache can grow by several GiB; removing it makes the next fresh build cold.

For repeated edits on [local x86-64 Linux](https://hardt-llc.github.io/hum/docs/native.html#local-rattle), set `HUM_BAZEL_SERVER=1` alongside `HUM_LOCAL_RATTLE`. The project launcher and Linux CLI can then reuse Bazel’s in-memory analysis in the same workspace. A server started by Hum exits after 60 idle seconds. Run `bazel shutdown` in that workspace to stop it sooner. Docker builds still use one process per command.

The development server listens on loopback without authentication by default. Don't put it behind a public proxy. To talk to a worker over stdin and stdout without HTTP, run `./hum worker examples/counter`.

### Tests

```sh
npm ci --ignore-scripts           # Runtime adapters, sql.js and Playwright
./hum test                        # Build examples and site, then run Rattle, CLI and host tests
bash site/build.sh                # Render the site and demos from those binaries (Go 1.20+)
HUM_BROWSER=chrome npm run test:browser
HUM_BROWSER=chrome npm run test:site
HUM_BROWSER=chrome npm run test:export
```

If you don't have Chrome, run `npx playwright install chromium` and omit `HUM_BROWSER=chrome`.

For a shorter feedback loop in a framework checkout, choose the check that exercises your change:

```sh
./hum test bench                  # HTTP client and service evidence tests, no application builds
./hum test http                   # One checked counter, real sockets, descriptor pressure and brief churn
./hum test http --no-build        # Repeat against that executable, without starting Bazel
HUM_BROWSER=chrome ./hum test site # Publisher, guide, three demos, downloads and browser checks
```

These do not replace `./hum test` or change generated projects. The site check builds its own binaries. The HTTP check uses Python 3 in the pinned Linux image (or locally with `HUM_LOCAL_RATTLE`). Omit `--no-build` after changing Rattle code: the flag explicitly tests the last executable, not the current sources. Use the benchmark workflow for timings; a smoke run checks correctness, not speed.

On a successfully published base, edits confined to existing guide chapters, the homepage, site CSS and JavaScript, `README.md` or `AGENTS.md` run the site check. Editing the HTTP tutorial also runs its example in a fresh server starter. Edits to `host/audit.sh`, `host/audit.awk` or the audit and starter creation tests add the offline tests and a private preview from the packaged CLI. These checks combine when a change touches more than one group.

New, removed, renamed or unrecognized files and manual runs use the full pipeline. The native board builds alongside the framework. Linux packaging, generated models and standalone starters then run in parallel against the same checked binaries and archives. Deployment requires every applicable job to pass.

Set `HUM_BROWSER=chrome` on `./hum test` for browser-based OIDC. For the full integration run, use **eight separate empty disposable PostgreSQL databases** (`HUM_TEST_POSTGRES`, `HUM_TEST_RECOVERY_POSTGRES`, `HUM_TEST_DISPATCH`, `HUM_TEST_CATALOG`, `HUM_TEST_FIELDNOTES`, `HUM_TEST_TRIAGE`, `HUM_TEST_ONCALL`, `HUM_TEST_JOBS`) and a disposable Redis server (`HUM_TEST_REDIS`). Supply connection URLs, never application databases: the tests create and drop tables and write expiring Redis keys. Set `HUM_TEST_NATIVE_PG=1` and `HUM_TEST_NATIVE_TLS=1` for isolated local and TLS Docker clusters. Set `HUM_TEST_OTLP_TLS=1` to test collector certificate checks with OpenSSL. For S3, set `HUM_TEST_S3_GATEWAY` to the full path of [VersityGW v1.12.0](https://github.com/versity/versitygw/releases/tag/v1.12.0). Tests run a private instance on loopback. CI includes these services and Chrome. Set `HUM_TEST_PACKAGE_GITHUB=1` to also check a pinned public GitHub dependency.

After `./hum test`, run `./hum worker bench/routes` for a [routing microbenchmark](bench/routes/src/main.rt). It times `Router::handle` over five batches of 500 GETs after warmup, with one or 64 literal paths and one overlapping capture. The median includes target parsing and an empty response, not sockets, worker startup, authentication or SQLite. It does not measure HTTP throughput.

## Write an interactive view

Start with [the counter](examples/counter/src/main.rt). In a starter, `app/BUILD.bazel` declares the binary, `app/src/main.rt` is the entire app, and `app/app.css` is optional. `./hum new` refuses to overwrite an existing destination.

For an existing package, add `deps = ["//lib/hum", "@rattle//library/std"]` to the binary target. Import `hum::{App, Data, View, run}`, implement `App` for your model, and call `run(model)`.

- **Messages** implement `Copy`. Use small values or stable IDs. Keep strings and collections in the model.
- **`update`** receives the message and any submitted fields. Validate the fields and check permissions here. A valid binding says nothing about whether the user may perform the action.
- **`view`** borrows the model and writes HTML and bindings in one pass. Keep I/O and state changes out of it. A component is an ordinary function that takes `&mut View<Msg>`.

Here's a row from a checklist, stripped down to its key, title, and one action:

```rust
fn item(ui: &mut View<Msg>, task: &Task) {
    ui.el(Tag::Li).key(&task.id.to_string()).with(|ui| {
        ui.text(&task.title);
        ui.button(Msg::Remove(task.id)).text("Delete");
    });
}
```

The full example separates the [model and updates](examples/desk/src/main.rt) from the [view](examples/desk/src/screen.rt). To [share a control](https://hardt-llc.github.io/hum/docs/views.html#reuse) across apps, take `&mut View<M>` and let the caller supply messages of type `M: Copy`. The checklist uses one `title_form` for both adding and editing.

`ui.el(tag)` returns a [linear `Element`](lib/hum/src/view.rt). It borrows the view and has no `Drop` implementation. You have to finish it with `.with(...)`, `.text(...)`, or `.empty()`. Use `.empty()` for `Tag::Input`, `Tag::Img`, and `Tag::Br`.

`Tag` and `Attr` are closed enums. Hum escapes text, keys, and attribute values. There is no raw HTML, inline script, or inline style API. `.href()` accepts `https://`, `#`, `./`, `../` and local paths beginning with one `/`. `ui.image("./assets/mark.svg", "Hum").empty()` accepts only the two relative prefixes. Serve local assets from an explicit file list, as the [site host](site/build.mjs) does. You're responsible for valid nesting and unique keys among siblings.

A key identifies a DOM node across renders. Use the item's ID rather than its position if rows can move. For `Details`, `Attr::Open` sets the initial state. After that, the browser remembers the user's choice. Change the key to start over.

### Link to a screen

Bind navigation once on a stable element, including on the not-found screen. Use real links rather than click handlers:

```rust
ui.el(Tag::Main).on(Event::Navigate, Msg::Navigate).with(|ui| {
    ui.link("/?state=open").text("Open tasks");
    ui.link("/tasks/2").text("Task 2");
});
```

The second link points to `#/tasks/2`. In `update`, read the URL from `data` when handling `Msg::Navigate`:

```rust
fn task_id(data: &Data) -> Option<u32> {
    let route = data.route()?;
    route.at("/tasks/:id")?.u32("id")
}
```

`route.at(...)` matches the entire decoded path. Query fields stay separate in `route.query()`. A direct link sends a navigation event after the first render; Back and Forward use the same session. Normal anchors such as `#notes` stay in the browser. These are [UI routes](https://hardt-llc.github.io/hum/docs/routing.html), not HTTP endpoints. They work under a static host's path prefix without redirects or rewrites.

### Events and forms

| Binding | What `update` receives |
| --- | --- |
| `ui.button(msg)` or `.on(Event::Click, msg)` | The bound message |
| `.on(Event::Input, msg)` or `.on(Event::Change, msg)` | The message and `data.get("value")`; checkboxes and radio buttons also report `data.get("checked")` |
| `ui.form(msg)` | The message and named string fields. `data.get(name)` returns the first value. `data.fields()` preserves order and repeated names. |
| `.on(Event::Navigate, msg)` | The message and one `url` field. Use `data.route()` to parse it. |

Use `data.single("title")` to reject missing or repeated names, `data.text("title", 100)` for trimmed, nonempty text of at most 100 Unicode scalar values, and `data.u32("id")` for an unsigned decimal with no sign or padding. File bytes need a [multipart HTTP route](https://hardt-llc.github.io/hum/docs/files.html#handlers), not a live event.

With `.reset_on_submit()`, Hum resets only fields that haven't changed since submission. **An accepted event can still fail your app's validation.** Keep the form mounted and return `Attr::AriaInvalid` set to `"true"` on the form or a field to [preserve the draft for correction](https://hardt-llc.github.io/hum/docs/events.html#reset).

The browser sends one event at a time over HTTP or to the local worker. It coalesces consecutive queued `input` events for the same control. Each response contains a full HTML fragment. The browser matches keys and tags and patches the existing DOM. Listen for `hum:render` on `#hum-root` to inspect `{revision, kind, slot}` in the event's `detail`.

To use a different transport, create a [session](lib/hum/src/lib.rt) with `Session::new(model)`. Read `html()` and `revision()`, then call `dispatch(revision, slot, event, &data)`. If it returns `false`, send back the current frame without replaying the action.

## What Rattle checks

Rattle targets x86-64 Linux. Its [toolchain](https://github.com/anthropics/rattle/blob/main/rattle/README.md) doesn't emit browser Wasm. Hum uses [plain Rattle](https://github.com/anthropics/rattle/blob/main/rattle/docs/GUIDE.md) for linear types and contracts, and the same compiler's `#![dialect(Rust)]` for UI and I/O. There's no translation to Rust, procedural macro, or browser FFI step.

The [event resolver](lib/hum/src/dispatch.rt) is a `#[total]` function. Its two postconditions and the [AnTT specification](lib/hum/specs/Lib.antt) describe both directions of the lookup: it returns the bound message and the next revision **if and only if** the revision matches, there's room to increment it, the slot exists, and the event kind matches. The last `u32` revision never wraps back to zero. On a rejected lookup, the HTTP host returns `409` with the current view. The browser displays it without retrying the event.

For HTTP routes, `extend` checks each bit appended to a path rank without overflow and preserves the lead of a more specific prefix. `prefer` accepts a candidate if and only if the method matches and the rank is strictly higher. `policy_denial` distinguishes absent credentials from insufficient authority. `affected_row_error` and `transaction_veto` check cardinality and failure propagation, including when a callback replaces its database handle. For a stored write, `commit_size` accepts exactly a 200–399 response and a nonempty snapshot of at most 64 KiB that fits beside its reply in a 2 MiB frame. These [total functions](https://hardt-llc.github.io/hum/docs/dispatch.html) do not prove URL decoding, handler behavior, SQL transactions, disk durability or authorization.

The [access and transaction contracts](https://hardt-llc.github.io/hum/docs/dispatch.html#access) reject session or role metadata without a principal, require an exact role match in a bounded slot, and prevent a failed SQL transaction from returning a commit-eligible status. `manage` requires an authenticated owner or an elevated grant. `publish` requires authorization, a draft and a matching positive revision with space to advance. `statement` limits SQL work and denies writes during reads. `commit_sql` gates native commits, and `next_revision` rejects stale or overflowing increments. These predicates do not verify the credential source, the application's choice of permissions or the database engine.

`bounded_transfer` checks that a positive amount can move between two bounded balances and that their sum is unchanged, even when the sum would overflow a `u32`. The [ledger](examples/ledger/src/main.rt) uses the checked arithmetic for purchases and refunds. Conditional SQL updates and rollback, not the arithmetic proof, protect against replay of an accepted refund.

[Settle a partial order](https://hardt-llc.github.io/hum/docs/dispatch.html#orders) with `LineOrder::place`, `fulfill`, `cancel` and `refund`. Fulfilling a line captures only the shipped value. Cancelling releases the remaining stock. Ledger writes both stock and order state in the same transaction, rejecting stale revisions.

Use [`hum::verified`](https://hardt-llc.github.io/hum/docs/dispatch.html#verified) in ordinary handlers without writing a proof. Triage uses `Quota::reserve` and `release` to keep invitations and members within a workspace’s seat limit. Fieldnotes uses `Revision::advance` to bind the observed and next revisions in one conditional update. Rattle checks the underlying arithmetic. The application must still check permissions and the number of rows changed.

The same [ledger example](https://hardt-llc.github.io/hum/docs/state.html#stock) uses `Inventory` and `Reservation` to hold, confirm or release stock. `Payment` limits cumulative captures to the original authorization and refunds to captured funds. A refund never reopens capture room. These are [checked accounting operations](https://hardt-llc.github.io/hum/docs/dispatch.html#payments), not a payment processor.

The `hum` script pins an [unofficial toolchain image](https://github.com/martinshane/rattle-toolchain) by digest, based on [upstream revision 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56). The default `checked=take` trusts prechecked upstream logic and standard library results. The build checks this project's contracts and proofs locally.

To recheck the upstream dependencies too, use a local Rattle build on x86-64 Linux. Set `RATTLE_HOME` to the upstream `rattle/` directory containing `build/rattle` and `MODULE.bazel`:

```sh
bazel build --override_module=rattle="$RATTLE_HOME" --config=recheck //examples/desk
node host/server.mjs --css examples/desk/app.css -- bazel-bin/examples/desk/desk
```

[Rattle's trust assumptions](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) still apply. The dispatch proof doesn't establish application correctness, HTML safety, or the correctness of the [Node host](host/server.mjs), [browser runtime](web/hum.js) or [emulator adapter](web/process.js).

## Run on a private network

An HTTP router shares state across callers. The server example uses one SQLite file at `/var/lib/hum/app.sqlite` on the `app_data` volume. Run one instance per database. An interactive `App` gives each document a separate worker and model. Reloading an interactive page creates a new document.

### Build the image

Use a trusted build machine. The toolchain can read the entire workspace, so keep secrets **outside** it. The deployment host needs x86-64-v3 Linux, Docker Engine 25 or later, and Compose v2.

```sh
./hum release examples/desk hum-desk:local
./hum release examples/server hum-server:local
npm ci
HUM_BROWSER=chrome npm run test:release
```

The release command runs the library tests and requires the app's `.verdict` before packaging it. The image contains the native app, Node host, browser script, CSS and installed runtime adapters. Install required adapters before building an image. Hum rebuilds them with npm from pinned versions without executing install scripts. It needs neither the compiler nor a Docker socket at runtime. The host and app share a container and UID. They aren't sandboxed from each other.

The release tests use the checklist and server images, isolated Compose projects and temporary accounts. They check TLS, authentication and persistence across container replacement. In a starter, run `./hum release app hum-score:v1` and `export HUM_IMAGE=hum-score:v1`. Builds stay local. To deploy elsewhere, use a trusted registry and pin the image by digest.

For managed deployments, [preview a rollback](https://hardt-llc.github.io/hum/docs/operations.html#rollback) with `./hum deploy "$PREVIOUS" --rollback-from "$CURRENT" --keys` using the original overlay and full local image IDs. It replaces only the app, not the proxy or database. The isolated [recovery drill](https://hardt-llc.github.io/hum/docs/operations.html#drill) checks worker loss and unavailable SQLite storage against acknowledged writes.

For the HTTP example, run `./hum release examples/server hum-server:local` and `export HUM_IMAGE=hum-server:local` before starting Compose. A server starter uses `./hum release app hum-server:local` instead.

### Set up the proxy

The [Compose example](deploy/compose.yaml) publishes only [Caddy](deploy/Caddyfile), on `127.0.0.1:8443` by default. Caddy issues a certificate from its local CA and authenticates each user with HTTP Basic authentication over TLS.

Run this once in Bash. Keep the path in `HUM_SECRETS_DIR` for future deployments. Use a unique, stable ID for each user.

```bash
umask 077
export HUM_SECRETS_DIR="$(mktemp -d "$HOME/.hum-secrets.XXXXXXXX")"
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "$HUM_SECRETS_DIR/proxy"
# Compose preserves file permissions. Keep the directory at 0700 and let UID 1000 read the mounted file.
chmod 0444 "$HUM_SECRETS_DIR/proxy"
caddy=caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
read -rsp 'Password for alice: ' password; printf '\n'
if [[ -n $password ]]; then
  hash=$(printf '%s' "$password" | docker run --rm -i --network none "$caddy" caddy hash-password --algorithm bcrypt) &&
    printf 'alice %s\n' "$hash" > "$HUM_SECRETS_DIR/users"
fi
unset password hash
```

The `users` file has one `ID bcrypt_hash` pair per line. Sharing an account also shares session ownership and quotas. Caddy mounts both files; the app mounts only `proxy`. Use `--force-recreate` on the proxy after changing accounts, and on both services after rotating the shared secret.

### Start and check the service

Preview the [private deployment](https://hardt-llc.github.io/hum/docs/deployment.html#deploy) with `./hum deploy hum-desk:local`. Add `--apply` to replace the services and verify the running app image and readiness. For an HTTP app with the second credential below use `./hum deploy hum-server:local --keys`. Back up the database first. To run Compose manually instead:

```sh
docker compose -f deploy/compose.yaml up -d --wait
docker compose -f deploy/compose.yaml cp proxy:/data/caddy/pki/authorities/local/root.crt "$HUM_SECRETS_DIR/root.crt"
curl --cacert "$HUM_SECRETS_DIR/root.crt" --user alice https://localhost:8443/
docker compose -f deploy/compose.yaml logs --tail 30 app
```

To serve other machines, set `HUM_BIND_IP` to a private interface, `HUM_HOSTNAME` to a lowercase internal DNS name, and `HUM_HTTPS_PORT` to the external HTTPS port before starting Compose. Restrict access at the firewall. Distribute only the public CA certificate through your organization's trust process. Keep TLS verification enabled. Protect the `caddy_data` volume: it holds the CA private key.

### Require a second credential for an HTTP router

The default Compose setup authenticates at the proxy only. For a browser sign-in in addition to HTTP Basic, issue a Hum key for the same ID as the proxy account. Run these commands in the same shell as the proxy setup, with `HUM_IMAGE` set to the HTTP image:

```sh
./hum key alice "$HUM_SECRETS_DIR/keys"
chmod 0444 "$HUM_SECRETS_DIR/keys"
docker compose -f deploy/compose.yaml -f deploy/keys.yaml up -d --wait
```

Keep the directory private and use both Compose files for subsequent deployments. Caddy strips `Authorization` after checking Basic credentials, so a second Bearer header cannot be used here. Use the native sign-in form. Change the key file as its owner, restore read permissions and recreate the app to reload the file. A restart clears local browser sessions. With Redis, drain replicas using the old key file. Signing out does not sign out of Caddy.

### Bring your own authentication

You can replace Caddy with an SSO proxy. Keep `app:4317` on a private network accessible only to that proxy. Set `HUM_ORIGIN` to one HTTPS origin with no path or trailing slash. Authenticate every public route, preserve the external `Host` and browser `Origin`, strip `Authorization`, and **overwrite** both of these headers:

- `X-Hum-Proxy`: the 64 lowercase hex digits in `/run/secrets/hum_proxy`. Keep this value out of request and error logs.
- `X-Hum-User`: a stable, case-sensitive ID of 1 to 128 ASCII letters, digits, or `_.@+-` characters.

Methods other than `GET`, `HEAD` and `OPTIONS` require an `Origin` matching `HUM_ORIGIN`. Hum rejects conflicting origins, duplicate authentication headers, and cross-site requests. It doesn't infer identity or origin from forwarding headers. An HTTP handler reads the authenticated ID with `req.user()`. Live documents use `X-Hum-Session`; another user can't use that token to edit or close the document. Your app owns authorization for individual resources and any durable storage.

### Limits and shutdown

| Variable | Default | Behavior at the limit |
| --- | ---: | --- |
| `HUM_MAX_SESSIONS` | 32 | New documents or browser sign-ins get `503`. Existing sessions stay open. |
| `HUM_MAX_PER_USER` | 6 | Additional documents or sign-ins for that user get `429`. |
| `HUM_SESSION_SECONDS` | 3600 | Key-based sessions expire after this fixed lifetime (1 to 86400 seconds). |
| `HUM_READERS` | 0 | Add up to 8 read workers on a snapshot or PostgreSQL router. |
| `HUM_WRITERS` | 1 | Set the total writer count, 1–8. Multiple writers require PostgreSQL. |
| `HUM_MIGRATIONS_COMPAT` | unset | On an old hosted SQL app, accept one [reviewed expansion](https://hardt-llc.github.io/hum/docs/postgres.html#compatible-rollout) exported with `./hum migrate --manifest`. Use an absolute path. |
| `HUM_ACCOUNTS` | unset | Enable local password registration on one host with a separate private SQLite path. Do not combine with keys or Redis. |
| `HUM_AUTH_MODE` | unset | Defaults to a single credential source. `local-oidc` requires local accounts and an OIDC browser provider. It never links accounts by name. |
| `HUM_MAIL_DIR` | unset | Require verified email and enable password reset for local accounts. Mount an existing private, writable outbox and configure a relay. |
| `HUM_VISITS` | unset | Set to `1` to enhance marked links and forms on hosted HTTP pages. Mutually exclusive with `HUM_PAGE_SCRIPT`. |
| `HUM_REDIS`, `HUM_REDIS_NAMESPACE` | unset | Configure both for shared HTTP sessions or PostgreSQL job dispatch. Connection loss withdraws readiness until [Redis recovers](https://hardt-llc.github.io/hum/docs/redis.html#recovery). |
| `HUM_JOB_ROLE` | both | With Redis jobs, use `producer` to reserve work or `consumer` to execute it. |
| `HUM_OTLP_TRACES_URL` | unset | Send [completed spans](https://hardt-llc.github.io/hum/docs/operations.html#otlp) to a trusted collector reachable from the host. Export failure does not fail requests. |
| `HUM_INSTANCE_ID` | unset | Identify a hosted replica in structured logs, traces and private metrics. Use a stable non-secret name such as `west-1`. |
| `HUM_REQUESTS_PER_MINUTE` | 240 | App requests share a 60-second window starting at the user's first request. Excess requests get `429` with `Retry-After`. |
| `HUM_IDLE_TIMEOUT_MS` | 900000 | The idle document worker exits. Further events get `410`. |
| `HUM_FRAME_TIMEOUT_MS` | 30000 | The host stops the unresponsive worker and returns `504`. |
| `HUM_PRE_DRAIN_MS` | 0 | Withdraw readiness on SIGTERM, then serve routed traffic for 0–60000 ms before closing admission. [Rolling deployments](https://hardt-llc.github.io/hum/docs/operations.html#rolling-drain) need overlapping replicas. |

The idle timeout applies only to live documents. A router admits up to 32 requests, including bodies in transit. Overload returns `503`. A failed worker or uncertain database commit makes `/readyz` return `503`. Established file-backed and PostgreSQL routers [rebuild the pool](https://hardt-llc.github.io/hum/docs/operations.html#recovery) once dependencies recover. Volatile state and snapshots on Node 22.13–22.14 or 23.0–23.9 require an explicit restart. The host never replays writes or silently resets the application.

The browser asks the host to close a document on navigation. If the document enters the back/forward cache or the request never arrives, the worker can live until the idle timeout.

Events are limited to 64 KiB and 64 fields. Worker frames are limited to 2 MiB. The host tracks up to 4,096 user rate windows. Compose gives the app a read-only root filesystem and caps it at 2 CPUs, 768 MiB of memory, and 256 PIDs. Measure your own workload before changing these limits.

- **Startup.** Before listening, the host reads the worker greeting. It keeps a router alive or checks that invalid input leaves an initial live view unchanged. `GET /healthz` and `GET /readyz` are loopback-only probes inside the container. Neither opens a session. Readiness doesn't imply spare capacity. Don't publish the probes.
- **Logs.** Watch `status`, `ms`, and `sessions` in the host's JSON logs. For `429` or `503`, check request rates and capacity. For `502` or `504`, check worker failures and latency. Logs omit user IDs, query strings, headers, and form values. Worker stdout is reserved for the protocol. Only the development host forwards worker stderr. Don't automatically retry actions with unknown outcomes.
- **Shutdown.** `docker compose -f deploy/compose.yaml stop` sends `SIGTERM`. After any configured pre-drain interval the host stops accepting connections, waits up to 15 seconds for in-flight requests, then closes remaining connections and workers. Compose allows 85 seconds. Replacing a single instance interrupts service and resets local pages.
- **Upgrades and rollback.** Keep the previous image digest, settings and secrets. For stored apps, stop the app and back up `app_data` before changing the snapshot format. There is no automatic migration. Set `HUM_IMAGE` to the new digest, bring the project up with the same Compose files, then sign in and make an edit. A rollback needs a compatible database as well as the old image. Don't use `down --volumes` on a deployment you intend to keep: it deletes the CA and application data.

## Design notes

[Elm](https://guide.elm-lang.org/architecture/) and [Yew](https://yew.rs/docs/advanced-topics/struct-components/lifecycle) informed the update loop and typed messages. Rather than keep callbacks alive across renders, Hum rebuilds the binding table alongside the HTML, reusing both buffers.

The distinction between a key and a slot matters. A key follows a row across renders, as in [Leptos](https://book.leptos.dev/view/04_iteration.html). A slot is valid for one revision. The browser protects local edits while a response is in flight, much as [Phoenix LiveView](https://hexdocs.pm/phoenix_live_view/syncing-changes.html) does. Live documents use sequential HTTP requests; WebSocket and SSE routes are separate opt-in services.

Like [Gin](https://gin-gonic.com/en/docs/routing/param-in-path/), Hum routes by method and path with named parameters. A Rattle handler borrows state and returns a response rather than writing to a socket. The same `:id` syntax works in a live view, where the checklist uses a fragment to keep browser history without a full reload or a server rewrite rule.

## License

Hum is released under the [MIT License](LICENSE). Browser exports include [elf-in-browser](web/elf-license.txt) under the MIT License and the Rattle distribution notices in `rattle-licenses.tar.gz`. Keep these files with your app. The Dispatch demo includes sql.js, its license and contributor list. The site bundles [Geist](site/assets/geist-license.txt) and [Newsreader](site/assets/newsreader-license.txt) under the SIL Open Font License 1.1 and [Phosphor icons](site/assets/phosphor-license.txt) under the MIT License.
