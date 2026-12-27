# Your first app

Run the starter counter, then change one click from one point to two.

## Start the counter {#package}

[Install Hum](deployment.html#install) and check the [build prerequisites](index.html#prerequisites). This walkthrough uses the hosted live counter and watcher, which need Node.js. For a native HTTP counter, use `hum new score`, then `cd score` and `hum dev`. For the live counter, run:

```sh
hum new --hosted score && cd score
```

If you have the full Hum checkout, use this instead, from its root:

```sh
./hum new --hosted ../score && cd ../score
```

From `score`, start the watcher and leave it running:

```sh
./hum watch app 4319
```

Open `http://127.0.0.1:4319`. Click the add button: the count goes from 0 to 1. Click **Reset** to return to 0.

## Find what a click does {#source}

Open `app/src/main.rt`. In `view`, the add button sends `Msg::Add`. In `update`, the matching arm changes the count. `main` starts the app at zero.

```include app/src/main.rt
```

## Score two points {#score}

In `update`, replace the `Msg::Add` arm with:

```
Msg::Add => self.0.saturating_add(2),
```

In `view`, give the button a matching label:

```
ui.button(Msg::Add).text("Add two");
```

## Try the change {#edits}

Save the file. When the terminal prints **Checked app**, refresh the page. Click **Add two** twice, then **Reset**: you should see 2, then 4, then 0. Refreshing starts a new counter; the watcher does not reload the tab. If the build fails, the old app stays available. Fix the reported error and save again.

**You can stop here.** Press Ctrl+C to stop the watcher. To share the counter, [export it as static files](browser.html#export) that run [in a browser](browser.html). The recipes below create separate database projects; they do not change the counter.

## Generate a tickets API {#generate-resource}

Use an installed `hum` from the directory that should contain the new project, or use `./hum` from the full checkout. The hosted SQLite examples need Node 24.16+ LTS or 26.1+. For projects without Node, use the [native resource](native.html#resource) or [native model generator](native.html#models).

```sh
hum generate --hosted resource tickets title:text priority:integer active:bool --ci --dry-run
hum generate --hosted resource tickets title:text priority:integer active:bool --ci
cd tickets
./hum test
./hum watch
```

The preview writes nothing. Generation requires a new destination; `--ci` adds a test workflow. Open `http://127.0.0.1:4317/docs` for the field limits and request shapes, or run `./hum openapi`. From another terminal, create and list a ticket:

```sh
base=http://127.0.0.1:4317/tickets
curl -i -H 'Content-Type: application/json' -d '{"title":"Restock paper","priority":2,"active":true}' "$base"
curl -s "$base?size=1"
```

To replace a ticket, use its returned ID in the URL and send its current revision with all fields. This example assumes ID 1 and revision 1:

```sh
curl -i -X PUT -H 'Content-Type: application/json' -d '{"revision":1,"title":"Order placed","priority":1,"active":false}' "$base/1"
```

A stale revision returns `409`; read the latest record before retrying. Keep applied SQL unchanged and append new steps to `MIGRATIONS`. The generated service has no application-specific access policy. [Configure access](security.html) before exposing writes.

## Customize the count endpoint {#custom-api}

In a new tickets project, `GET /_custom/count` counts all tickets. To count only urgent tickets, open `app/src/custom_api.rt`, set `COUNT_PATH` to `"/_custom/urgent-count"`, and replace the query in `count`:

```rust
let row = db.query(
    "SELECT COUNT(*) AS count FROM resource_tickets WHERE field_active = 1 AND field_priority >= 2",
    vec![],
)?.pop().unwrap();
```

In `register`, change the operation summary to `Count urgent tickets` and describe the response as the count of active tickets with priority 2 or above. After the watcher checks the edit, run:

```sh
curl -s http://127.0.0.1:4317/_custom/urgent-count
```

The response is `{"count":0}` if no tickets qualify. Keep custom handlers and their `ApiOperation` entries together in `register`; model updates leave this file alone. In an admin project the starter handler requires sign-in and the first collection’s role. Explicitly require every other collection role your handler reads: generated model policies do not carry over.

## Generate related projects and tasks {#generate-models}

Stop any server on port 4317. In the directory where you want a new project, save this as `schema.json`. Declare parents first: `project_id:ref:projects` makes an existing project ID mandatory on each task.

```json
{
  "models": [
    {"name": "projects", "fields": ["title:text"]},
    {"name": "tasks", "fields": ["title:text", "done:bool", "project_id:ref:projects"]}
  ]
}
```

```sh
hum generate --hosted models tracker schema.json --ci
cd tracker
./hum test
./hum watch
```

From another terminal, create a project, then use its returned ID in both task requests below in place of `1`:

```sh
base=http://127.0.0.1:4317
curl -s -H 'Content-Type: application/json' -d '{"title":"Warehouse"}' "$base/projects"
curl -s -H 'Content-Type: application/json' -d '{"title":"Count stock","done":false,"project_id":1}' "$base/tasks"
curl -s "$base/tasks?project_id=1&size=10"
```

A missing parent returns `409`. Before deleting a project, delete or reassign its tasks. See [generated queries](sql.html#generated-queries) for filtering and sorting. As with tickets, [configure access](security.html) before exposing writes. `./hum test` uses in-memory SQLite by default. If you enable PostgreSQL tests, point them only at a new, empty disposable database: they leave migrated tables behind.

## Generate a private admin site {#admin}

Stop the previous watcher. From the directory containing [schema.json](#generate-models), generate a separate project and issue a local operator key:

```sh
hum generate --hosted models office schema.json --admin --ci
cd office
./hum test
keys=$(mktemp -d)/keys
./hum key operator "$keys" --roles admin
HUM_KEYS="$keys" ./hum watch
```

Keep the printed key private. Open `http://hum-4317.localhost:4317/`, sign in, and choose **Projects** → **Create record**. Save a title, then create a task under **Tasks** using the new project ID. Follow the project link to see its related tasks, or use [relationship search](sql.html#related-search). If a second editor saves first, your save returns `409` rather than overwriting their work.

Each collection requires its exact role for dashboard and JSON data access. A model setting such as `"admin":{"role":"stock-team"}` replaces `admin`; it does not grant access to both roles. Give operators both roles if they need to traverse that relationship. An authorized record still shows its reference IDs. Without credentials the data stays closed. See [mapped identity roles](identity.html#authorize) and [listener and key settings](native.html#keys). Keep the experimental server private: the host’s sign-in rules, not collection roles, govern `/docs` and `/openapi.json`.

For bulk deletion, review the selected rows before confirming. If any row changed, disappeared or is still referenced, none are deleted. Browser writes require the session’s own origin.

Use **Import / export** to copy field values, not to back up a database. Exports ignore list filters; pause writers for a stable multi-batch copy. Importing allocates fresh IDs every time, even for a repeated batch. Parent IDs are copied literally: check them in the destination first. An invalid row rolls back the whole batch.

## Update an existing model {#update-models}

To give existing tasks priority 0 and let each task have notes, save the complete desired declaration as `next.json` beside `tracker`, not inside it:

```json
{
  "models": [
    {"name": "projects", "fields": ["title:text"]},
    {"name": "tasks", "fields": ["title:text", "done:bool", "project_id:ref:projects", "priority:integer"], "defaults": {"priority": 0}},
    {"name": "notes", "fields": ["task_id:ref:tasks", "body:text"]}
  ]
}
```

Preview from that directory with the current generator:

```sh
hum generate --hosted models tracker next.json --update
```

The preview neither writes files nor opens a database. Review the defaults and page limits: clients requesting more than the new maximum receive `400`. Updates can add models, indexes and scalar fields. New scalar fields on an existing model require literal defaults even on an empty database. Keep existing models, fields, types, indexes and configured roles; you cannot add a required reference to an existing table. An update does not upgrade the embedded framework.

For CI, add `--check`: exit `0` means up to date, `2` means changes are pending, and `1` means the plan could not be produced. Add `--plan-json` for a machine-readable plan.

Commit or back up the project, stop its watcher and pause other file writers. Then apply the file changes:

```sh
hum generate --hosted models tracker next.json --update --apply
cd tracker
```

**No rows have changed yet.** Review the generated code and SQL, then run `./hum test` and `./hum build`. New writes must include `priority`; coordinate the API change with clients. Back up the intended database, stop its SQLite server if applicable and check that `HUM_DATABASE` selects the [right database](sql.html#migrations). Run status first; migrate only when the target and pending steps are correct:

```sh
./hum migrate --status
./hum migrate
```

Migration uses the last built app. Never edit applied migration steps. Commit `.hum-models.json` and keep your `app/src/custom_api.rt` as a regular file if present. If the generator refuses edited or missing generated files, do not remove the manifest to force it through. For an unmodified alpha.14 project without a manifest, supply the exact previous declaration with `--previous` on preview and apply. If an update is interrupted, do not build or migrate the partial tree. Use `.hum-models-update/paths.json` and backups or source control to restore consistent files before removing the transaction directory and retrying.
