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

Edit `app/src/main.rt` for the model, validation and routes. The first table migration is `app/src/schema.sql`; after it has been applied, append a new step to `MIGRATIONS` rather than editing history. `tests/resource.test.mjs` exercises the API through the real HTTP host with a fresh in-memory database. `--ci` adds the same `./hum test` command to a GitHub Actions workflow. The generated routes have no application-specific access policy; [configure access](security.html) before publishing a writeable service.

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

The directory at `/` and the pages under `/admin/projects` and `/admin/tasks` render on the server with no scripts. The forms and the JSON endpoints use the same tables, validation and revision checks. New or edited textarea content uses LF line breaks; saving another field preserves the original text, including line endings written via JSON. Customize `app/app.css` independently of future model updates.

The exact `admin` role is required for **both** the screens and the data routes, including queries. Unauthenticated API callers receive `401`. A valid key without the role receives `403`. Without a configured credential source the data stays closed. [Mapped identity roles](identity.html#authorize) also work. The API description at `/docs` and `/openapi.json` lists data operations, not dashboard pages; the host’s sign-in rules apply to these descriptions, not the model role. Keep the server private. The [native listener](native.html#keys) accepts machine bearer keys, not hosted browser sessions.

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

Every added scalar on an **existing** model needs a `defaults` entry, even if the database happens to be empty. Use a JSON `true` or `false`, a signed 32-bit integer, or 1–200 Unicode characters of text without surrounding whitespace or NUL. The generator quotes text as a SQL literal; expressions and references are not backfills. Defaults on **new models** are optional. Future declarations may omit recorded defaults or repeat them unchanged.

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

`--admin` is a creation option. Updating an admin project keeps its role policy and regenerates pages for new fields and collections. Existing alpha.14 and alpha.15 projects retain their embedded framework and CRUD interface; an additive migration does not install the new query routes or a dashboard.

Commit `.hum-models.json` with the generated sources. It records the declarations in migration order, not database contents. Hum compares the previous generated build file, main module, model modules, SQL and HTTP tests byte for byte; it refuses edits, missing files, symlinks, unexpected numbered SQL migrations and occupied new paths. Unrelated files, styles, workflows and installed adapters are left alone. If you customize generator-owned files, maintain those changes yourself rather than dropping the manifest to force an update.

For an **unmodified alpha.14 models project** without a manifest, add `--previous schema.json` to both preview and apply. This must be the exact previous model declaration, not the desired one. Hum checks it against the existing generated files before adopting them. No previous schema is guessed. If a process was interrupted, do not run builds or migrations on a partial tree. Inspect `.hum-models-update/paths.json` (entry `N` names the target for `N.old` and `N.new`), restore the prior consistent files from backups or source control, then remove the transaction directory before retrying.
