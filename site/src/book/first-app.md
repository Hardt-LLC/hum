# Your first app

Turn the counter into a scorekeeper. Change the value of a click without touching the browser script.

## Create a package {#package}

Check the [build prerequisites](index.html#prerequisites). [Download the starter](../hum-starter.tar.gz) and unpack it in an empty directory:

```
mkdir score && tar -xzf hum-starter.tar.gz -C score && cd score
```

If you already have the full Hum checkout, run these commands **instead** from its root:

```
./hum new ../score
cd ../score
```

Both paths give you the same independent project. `app/` contains the counter, `lib/hum/` contains the framework and `./hum` runs the tools. No package installation is necessary. The generator refuses to replace an existing destination.

## Read the counter {#source}

Open `app/src/main.rt`. This is the whole application. Start at `main`: the call to `run` gives Hum a new model with an initial count of zero.

```include app/src/main.rt
```

Hum uses Rattle’s Rust dialect for UI and I/O. Despite the familiar syntax, this file goes to the Rattle compiler, not Cargo. The same x86-64 Linux binary can run on a server or [in a browser](browser.html).

## Score two points {#score}

Change the `Msg::Add` arm in `update` and the matching button in `view`:

```
Msg::Add => self.0.saturating_add(2),
```

```
ui.button(Msg::Add).text("Add two");
```

Run the new package on a separate port:

```
./hum watch app 4319
```

Visit `http://127.0.0.1:4319`. Click **Add two** twice, then **Reset**. The score should go from 0 to 2 to 4 and back to 0.

## Make another edit {#edits}

Change `2` to `3` and update the button label. Save the file. `./hum watch` checks the app again. When the terminal prints **Checked app**, refresh the page and click **Add three**. The score starts at zero and goes to 3.

A failed build leaves the last checked binary in place. Fix the error and save again. Hum never reloads the tab for you: refreshing discards the current model. Use Ctrl+C to stop watching, or `./hum dev` to build and serve just once.

Run `./hum test` to build your app and check the library tests. Run `./hum export` to [publish the scorekeeper as static files](browser.html#export).

## Generate a SQL resource instead {#generate-resource}

For a project without Node, follow [Generate a native resource API](native.html#resource). The steps below use the hosted generator.

Use an installed `hum` or the full checkout’s `./hum` from the directory that should contain your new project. A preview shows the destination, routes and files without writing them:

```
hum generate resource tickets title:text priority:integer active:bool --ci --dry-run
hum generate resource tickets title:text priority:integer active:bool --ci
cd tickets
./hum doctor
./hum test
./hum watch
```

The generator never merges into an existing path. Choose 1–12 required fields. Names start with a lowercase ASCII letter and use letters, digits or separating underscores, up to 40 characters. `id`, `revision` and reserved names are rejected. Text is trimmed and limited to 200 Unicode characters; integers are signed 32-bit values; booleans must be JSON `true` or `false`, not strings. SQLite needs Node 24.16+ LTS or 26.1+.

Open `/docs` and expand a response schema to see the fields, types and limits. Edit `app/app.css` to style the reference. The hosted server reads this file; the native server embeds it at build time. For tooling, fetch `/openapi.json` or run `./hum openapi` without starting the server. Try a fresh development database from another terminal:

```
base=http://127.0.0.1:4317/tickets
curl -i -H 'Content-Type: application/json' -d '{"title":"Restock paper","priority":2,"active":true}' "$base"
curl -s "$base?size=1"
curl -i -X PUT -H 'Content-Type: application/json' -d '{"revision":1,"title":"Order placed","priority":1,"active":false}' "$base/1"
curl -i -X DELETE -H 'Content-Type: application/json' -d '{"revision":2}' "$base/1"
```

Use the `id` and `revision` returned by the service, not the sample numbers, when your database already has rows. `GET /tickets/:id` reads one item. A page contains `items` and `next_after`; pass a non-null cursor as `?after=<next_after>&size=1` to continue. An outdated revision returns `409` instead of overwriting a newer edit. Deleted IDs are not reused.

Add custom endpoints in `app/src/custom_api.rt`. The resource model and validation live in `app/src/main.rt`. The first table migration is `app/src/schema.sql`; after it has been applied, append a new step to `MIGRATIONS` rather than editing history. `tests/resource.test.mjs` exercises the API through the real HTTP host with a fresh in-memory database. `--ci` adds the same `./hum test` command to a GitHub Actions workflow. The generated routes have no application-specific access policy; [configure access](security.html) before publishing a writeable service.

## Add a custom endpoint {#custom-api}

New resource and models projects include a working `GET /_custom/count` endpoint. It returns `{"count":0}` on an empty database and counts the rows in the **first declared collection** as you add or delete records. The handler and its OpenAPI operation both live in **`app/src/custom_api.rt`**, which belongs to your app. Hum calls its `register` function once, before taking the OpenAPI snapshot. Model updates never rewrite this file. Older projects keep their original registration code.

For example, to count **active, high-priority tickets** instead of all tickets in the resource above, change `COUNT_PATH` to `"/_custom/urgent-count"`. In `count`, replace the query with:

```rust
let row = db.query(
    "SELECT COUNT(*) AS count FROM resource_tickets WHERE field_active = 1 AND field_priority >= 2",
    vec![],
)?.pop().unwrap();
```

In `register`, change the operation summary to `"Count urgent tickets"` and the response description to `"Active tickets with priority 2 or above"`. The existing `{count: integer}` response schema still fits. Save the file, run `./hum routes --json` to see the new method, path and summary, then `./hum watch`. From another terminal:

```sh
curl -s http://127.0.0.1:4317/_custom/urgent-count
```

To add another endpoint rather than replacing this one, register its handler on `app` and append a matching `ApiOperation` to `ops` inside the same `pub(super) fn register`. Use a distinct method and path such as `/_custom/urgent-count`; do not call `app.openapi()` a second time. Check its contract in `/docs` or with `./hum openapi`. Put app-specific HTTP tests in a separate file such as `tests/custom-api.test.mjs`, alongside the generated tests.

In an **admin** project, the extension runs in its own signed-in scope. Its starter `app.require(...)` also requires the first collection’s exact role. If an endpoint reads other collections, require their roles too; policies from generated model modules do **not** carry over. Use separate `app.scope` blocks for endpoints with different role requirements. A guard added inside the extension does not change the generated CRUD, dashboard or docs routes.

If `./hum check` fails, start with the first compiler error. Hum leaves the full output intact and adds hints for recognized errors. For an error inside a typed route macro, the hint points to the app’s invocation (for example `app/src/custom_api.rt:28:7`) when the compiler reports it. The expansion location may be in `lib/hum`; check the handler’s input or result type at the call site before changing the library.

## Generate related models {#generate-models}

Suppose each task belongs to one project. Save this declaration as `schema.json` in the directory where you want to create the service:

```json
{
  "models": [
    {"name": "projects", "fields": ["title:text"]},
    {"name": "tasks", "fields": ["title:text", "done:bool", "project_id:ref:projects"]}
  ]
}
```

```
hum generate models tracker schema.json --ci --dry-run
hum generate models tracker schema.json --ci
cd tracker
./hum test
./hum watch
```

`tracker` is the new project directory, not a route prefix. Each model name is its collection URL: `/projects` and `/tasks`. The generator reads a local UTF-8 JSON file (up to 32 KiB), requires no database connection, and refuses an existing destination. `--ci` and `--dry-run` are optional.

Declare 1–8 models with 1–12 required fields each. Use the same lowercase identifiers and scalar types as the [single-resource generator](#generate-resource). `field:ref:model` adds a required positive integer foreign key to an **earlier** model's `id`; self-references, cycles and forward references are not accepted. A model can reference several parents. Reference field names cannot be `size` or `after`, which control pagination. Unknown declaration properties and duplicate names are errors.

In a fresh database, create a project first, then use the `id` from its response to create and list its tasks. These commands assume the project and task each received ID `1`:

```
base=http://127.0.0.1:4317
curl -i -H 'Content-Type: application/json' -d '{"title":"Warehouse"}' "$base/projects"
curl -i -H 'Content-Type: application/json' -d '{"title":"Count stock","done":false,"project_id":1}' "$base/tasks"
curl -s "$base/tasks?project_id=1&size=10"
curl -i -X DELETE -H 'Content-Type: application/json' -d '{"revision":1}' "$base/projects/1"
```

The delete returns `409` because the task still refers to the project. Delete the task first, or use `PUT /tasks/:id` to send **all** its fields, its current `revision`, and the ID of a different existing project. Creating or replacing a child with a missing parent returns `409` without changing the database. A stale revision also returns `409`. List filters on different reference fields can be combined; keep those filters when following `next_after`.

Open `/docs` to inspect both models' API contracts, or export them with `./hum openapi`. `app/src/main.rt` wires the service; `app/src/model_projects.rt` and `app/src/model_tasks.rt` contain the typed records, routes and validation. `app/src/migrations/` holds the ordered SQL, including a foreign key and a `(parent field, id)` index for each reference. Keep applied steps unchanged. `tests/models.test.mjs` exercises the generated service over HTTP, including conflict handling, reparenting and filtered pagination. As with the single resource, add your [access policy](security.html) before exposing writes.

`./hum test` uses in-memory SQLite. To run the same HTTP scenarios on PostgreSQL too, run `./hum add postgres`, then `HUM_TEST_MODELS="$TEST_DATABASE_URL" ./hum test`. Use a **new, empty disposable database** for each run. The test applies the migrations and leaves the tables in place. Do not use an application database.

New projects have [filter, sort and summary endpoints](sql.html#generated-queries). Use `GET /tasks/_query/rows?eq_project_id=1&eq_done=false&sort=title` to list open tasks or `GET /projects/1/_children/tasks/project_id` to follow a relationship. Add `"indexes": [["project_id", "done", "title"]]` to the tasks declaration to index that lookup. Each model allows up to eight additional indexes over one to three distinct declared fields. Hum appends the ID for stable ordering. Do not repeat an automatic reference index.

## Generate an admin site {#admin}

Use the [two-model declaration](#generate-models) above. From the directory containing `schema.json`, create a **new project** with a private dashboard and JSON API:

```sh
hum generate models office schema.json --admin --ci
cd office
./hum test
keys=$(mktemp -d)/keys
./hum key operator "$keys" --roles admin
HUM_KEYS="$keys" ./hum watch
```

Save the printed key privately. Open `http://hum-4317.localhost:4317/` and sign in. Select **Projects**, then **Create record**. Enter a title, save, and note the allocated ID. In **Tasks**, create a task with that ID. Follow the project link on the task, then the related tasks link on the project. Open the same task in two tabs. After you save the first edit, the second returns `409` with your submitted values, not an overwrite. Delete the task before deleting its project.

The directory at `/` and the pages under `/admin/projects` and `/admin/tasks` render on the server without scripts. The forms and the JSON endpoints use the same tables, validation and revision checks. New or edited textarea content uses LF line breaks; saving another field preserves the original text, including line endings written via JSON.

Use **Filter and sort** to combine exact field filters. **Search all text fields** matches a substring in any declared text field, even one not displayed in the table. `%`, `_` and `!` are literal characters. Case matching follows the database: SQLite normally ignores ASCII case, while PostgreSQL normally distinguishes case. Search and exact filters apply together. For example, `/admin/tasks?q=stock&eq_done=false&eq_project_id=1&sort=title&dir=asc&size=10` lists open tasks for project `1` containing “stock”. **Next page** keeps the filters and resumes after the last sort value and ID. IDs break ties in the selected direction. This is not a frozen snapshot of a changing collection.

To remove several records, select their checkboxes, open **Delete selected records**, then **Confirm selected deletions**. A request accepts 1–16 distinct records and their displayed revisions. If any record has changed, disappeared, or is still referenced, none are deleted. Refresh the list and review the selection before trying again. Browser-session writes require the session’s own origin; a cross-site or origin-less form cannot submit the action.

**Search by Projects · Project id** on the Tasks page opens a relationship search. Enter `Warehouse` under **Parent text contains**, `stock` under **Child text contains**, and `No` under **Done equals**. A task must match all three conditions. Search examines all text fields on the relevant side; it does not expand a list of matching parent IDs in the browser. Follow **Next page** for more matches in task ID order. A reference is offered only when the parent has text to search and you hold both model roles. The [JSON route](sql.html#related-search) uses the same filters.

### Copy a batch of records

On a collection page, select **Import / export**. **Open batch as JSON** returns an array of field objects in ascending ID order. Use **Next export batch** for subsequent IDs. The export reads the collection, not the filters on the list you came from. Each batch is a separate read; pause writers if you need a stable copy. Exporting does not change the collection.

Paste the array into **JSON array**, then select **Import as new records**. For example, to create two tasks referencing project `1`:

```json
[{"title":"Count stock","done":false,"project_id":1},{"title":"Send report","done":false,"project_id":1}]
```

The form shows the model’s batch limit (at most 16). Every object needs all declared fields and must omit `id` and `revision`. Imports allocate fresh IDs and start at revision 1; submitting the same batch again creates another copy. Foreign-key values are copied literally, never remapped: check the destination parent IDs before importing across databases. If any row is invalid or references a missing parent, the whole request rolls back, including ID allocation. This is a way to copy field values, not a database backup. Both operations require the collection’s role, and browser writes require the session’s own origin.

### Give one collection its own role and screen

Each model defaults to the exact `admin` role. For an independently managed task queue, replace just the tasks declaration with:

```json
{
  "name": "tasks",
  "fields": ["title:text", "done:bool", "project_id:ref:projects"],
  "admin": {
    "role": "stock-team",
    "title": "Work queue",
    "labels": {"done": "Completed"},
    "columns": ["done", "title"]
  }
}
```

These settings are optional and only valid in an admin project. Titles and labels are plain text (1–80 characters); columns are distinct declared field names in display order. ID and revision are always visible. Edit the generated `app/src/admin_layout.rt` to change the common header, navigation or footer for all screens; preserve its content callback and the local sign-out form. Style it in `app/app.css`. These two files belong to you and are not overwritten by `--update`.

`stock-team` **replaces** `admin` on the task model; `admin` is not a bypass. With only `stock-team`, an operator can read and write tasks, but cannot open projects. Issue `./hum key operator "$keys" --roles admin,stock-team` to access both. The directory shows authorized collections only. Each model role guards all its HTML, JSON CRUD, filtered rows and summaries. Parent and child traversal endpoints require both roles. Reference IDs remain fields on the authorized record; the restriction is on reading the other collection, not on hiding identifiers or foreign-key validation. Unauthenticated data callers receive `401`; an authenticated caller without the required role receives `403`. Without a configured credential source, the data stays closed. [Mapped identity roles](identity.html#authorize) also work.

`/docs` and `/openapi.json` describe the API, not dashboard pages; the host’s sign-in rules apply to these descriptions, not the model role. Keep the experimental server private. See [native access](native.html#keys) before choosing a listener.

## Evolve a generated model {#update-models}

Add a priority to each existing task and let tasks have notes. Save the **complete desired declaration** as `next.json` beside `schema.json`, in the parent of `tracker/`:

```json
{
  "models": [
    {"name": "projects", "fields": ["title:text"]},
    {"name": "tasks", "fields": ["title:text", "done:bool", "project_id:ref:projects", "priority:integer"], "defaults": {"priority": 0}},
    {"name": "notes", "fields": ["task_id:ref:tasks", "body:text"]}
  ]
}
```

Preview with the current installed `hum` (or invoke the current framework checkout's `hum` by path). The destination is still a direct child of the working directory:

```
hum generate models tracker next.json --update
```

The plan lists the schema differences, column defaults and files it would change. Adding fields can reduce the maximum `size` accepted by a collection’s `GET` route because each row is larger. Check the old and new limits in the plan: clients requesting a larger page will receive `400`. The preview writes nothing, does not connect to a database and cannot tell you which migrations your database has applied.

### Check generated files in CI

From the same directory, run:

```sh
hum generate models tracker next.json --update --check
```

The exit status is **0** when the generated files already match, **2** when the declaration is valid but files would change, and **1** when the check cannot produce a valid plan. A missing or edited generated file, an incompatible schema or an interrupted update returns `1`, not `2`. A screen-only change can return `2` without adding a SQL migration. The check uses the same manifest replay and file checks as the preview. It never applies changes or opens a database.

For a CI job on a generated service, commit the desired declaration (for example, `tracker/schema.json`), check the service out in a directory named `tracker`, and run `hum generate models tracker tracker/schema.json --update --check` from its parent with the current generator installed. This makes a pending change fail the job without automatically rewriting checked-in files.

To save a machine-readable plan, use `--plan-json`:

```sh
hum generate models tracker next.json --update --plan-json > plan.json
```

With no pending changes, `plan.json` contains:

```json
{"version":1,"project":"tracker","pending":false,"migrations":[],"files":[],"pageSizes":[]}
```

`migrations` lists only the new steps in application order, each with its exact `id` and project-relative `path`. `files` lists every affected `path` and its `action` (`create` or `edit`). `pageSizes` lists changed collection limits as `{model, before, after}`; `before` is `null` for a new model. The JSON includes no SQL, column defaults, screen text or file contents. A valid JSON plan exits `0` even when pending, unless you also pass `--check` to select the three exit statuses above. On failure no JSON is written; diagnostics go to stderr. Neither flag can be combined with `--apply`.

### Apply an additive update

Every added scalar on an **existing** model needs a `defaults` entry, even if the database happens to be empty. Use a JSON `true` or `false`, a signed 32-bit integer, or 1–200 Unicode characters of text without surrounding whitespace or NUL. The generator quotes text as a SQL literal; expressions and references are not backfills. Defaults on **new models** are optional. Future declarations may omit recorded defaults or repeat them unchanged.

Projects generated with version 4 or later of `.hum-models.json` (alpha.18 onward) can initialize a new scalar from a different value on **each existing row**. For example, add `caption:text` to the existing projects model, set `"defaults":{"caption":"Untitled"}`, and set `"backfill":{"caption":"title"}` on that model. The column addition and copy run in the same migration transaction. Existing captions take their own project title; changing a title later does not change its caption. The default remains a literal for inserts that omit the SQL column; API callers must still supply it. The source must already exist on that model, have the same scalar type and not be a reference. A later declaration may omit the recorded copy instruction, but cannot change it.

When the plan looks right, commit or back up the project. Stop the development watcher and pause editors, formatters and other writers until the update finishes:

```
hum generate models tracker next.json --update --apply
cd tracker
./hum test
./hum build
./hum migrate --status
./hum migrate
```

**Applying the plan changes files, not rows.** Review the code and SQL before running them. Back up the intended database, stop its SQLite server if applicable, and make sure `HUM_DATABASE` selects the [right database](sql.html#migrations). `./hum migrate` uses the last built app. The new SQL leaves the old migration IDs, SQL and order intact, gives existing tasks priority `0`, and creates the notes table and relationship index. New `POST` and `PUT` requests still need every field, including `priority`; coordinate the change with clients before deploying the new binary. Repeating the same generator command makes no changes.

Updates may add models (including references to earlier models), scalar fields and indexes. Keep existing index definitions in the desired schema. An added index can include a field backfilled in the same update. Dropping or replacing an index, omitting or renaming a model or field, changing its type, default or reference target, and adding a required reference to an existing table are not supported. Reordering definitions does not reorder migration history.

`--admin` is a creation option. Repeat each existing model’s configured role in the desired declaration: an update cannot change or silently drop it. New admin projects can update screen titles, labels and column order without a database migration. Updates replay the renderer compatible with the embedded framework: alpha.17 retains its original search and bulk-delete screens, alpha.16 retains its original admin screens or JSON-only interface, and alpha.14/15 retains its original CRUD interface. An additive migration does not install relationship search, import/export or a newer framework into an older project.

Commit `.hum-models.json` with the generated sources. The manifest records the declarations in migration order, not database contents. In version 5 projects, also commit your `app/src/custom_api.rt` as a regular file, not a link. Updates check its presence, never its contents; if it goes missing, restore your copy rather than rerunning the generator. Hum compares the previous generated build file, main module, model modules, SQL and HTTP tests byte for byte; it refuses edits, missing files, symlinks, unexpected numbered SQL migrations and occupied new paths. Unrelated files, styles, workflows and installed adapters are left alone. If you customize generator-owned files, maintain those changes yourself rather than dropping the manifest to force an update.

For an **unmodified alpha.14 models project** without a manifest, add `--previous schema.json` to both preview and apply. This must be the exact previous model declaration, not the desired one. Hum checks it against the existing generated files before adopting them. No previous schema is guessed. If a process was interrupted, do not run builds or migrations on a partial tree. Inspect `.hum-models-update/paths.json` (entry `N` names the target for `N.old` and `N.new`), restore the prior consistent files from backups or source control, then remove the transaction directory before retrying.
