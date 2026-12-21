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

Open `/docs` to inspect both models' API contracts, or export them with `./hum openapi`. `app/src/main.rt` wires the service; `app/src/model_projects.rt` and `app/src/model_tasks.rt` contain the typed records, routes and validation. `app/src/migrations/` holds the ordered SQL, including a foreign key and a `(parent field, id)` index for each reference. After deployment, append migrations to the history in `main.rt` instead of editing applied steps. `tests/models.test.mjs` exercises the generated service over HTTP, including conflict handling, reparenting and filtered pagination. As with the single resource, add your [access policy](security.html) before exposing writes.

`./hum test` uses in-memory SQLite. To run the same HTTP scenarios on PostgreSQL too, run `./hum add postgres`, then `HUM_TEST_MODELS="$TEST_DATABASE_URL" ./hum test`. Use a **new, empty disposable database** for each run. The test applies the migrations and leaves the tables in place. Do not use an application database.
