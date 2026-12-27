# Build a shift handoff app

Dispatch lets two shifts share a list of notes. The HTML form and JSON API use the same Rattle router and SQL tables. Try both in one browser tab, then run a server to share notes between clients.

## Try a SQL rollback in your browser {#demo}

[Open Dispatch](https://hardt-llc.github.io/hum/try/dispatch/) in another tab and expand **Try the JSON API** above the board. Use the example note. Check your work with **View JSON** rather than reloading: a reload clears the demo database.

1. Select **Create a note**. `POST /api/notes` returns `201`. Look for the new note’s ID and its `open` status.
2. Select **Try both changes**. One `PATCH /api/notes` tries to resolve your note and a second note that doesn’t exist. Expect `409`. The demo runs `GET /api/notes` in a new transaction: your note is still `open`.
3. Select **Resolve this note**. With only the valid ID, the request returns `204` with no body. Choose **View JSON** and find the same ID with `"status": "resolved"`.

Choose **Back to handoff** and select **Reopen** on your note. Check **View JSON** again: the form changed the status back to `open`. You can do this offline after the first render, or [try the rollback with curl](#batch) on a local server.

## Send your own JSON requests {#console}

Open **API console** above the board. Choose `POST` and `/api/notes`, edit the example JSON and select **Run request**. The `201` response contains the new note’s ID. Choose `PATCH` and `/api/notes/:id`, enter that ID and run `{"status":"resolved"}`. A `204` has no body; the board shows the saved change. Use `GET /api/notes` to read it back, or `DELETE /api/notes/:id` to remove the resolved note.

Try a missing brace or an unsupported method for the selected route. You’ll see the router’s error without losing your draft. Each editable request keeps its own body when you switch routes or methods; **Restore example** replaces only the selected body. Requests are limited to 4 KiB of UTF-8 JSON. There’s no URL, authorization header or token to enter.

The public demo runs the actual [Dispatch executable](https://github.com/Hardt-LLC/hum/blob/main/examples/dispatch/src/main.rt) in a Web Worker. A small adapter sends form and JSON requests through its worker protocol and executes its SQL using [sql.js](https://sql.js.org/). Each tab has a separate in-memory SQLite database. Reloading clears your edits. Your notes are not posted to GitHub Pages, and there is no shared server, account or private credential. Do not enter sensitive data.

## Run native Dispatch with SQLite {#native}

For a shared board without a Node host, use the [native SQL starter and SQLite companion](native.html#sqlite). From a Hum checkout:

```sh
./hum new --native --sql ../shift
cd ../shift
mkdir -m 700 "$HOME/hum-dispatch-db"
export HUM_NATIVE_SQLITE="$HOME/hum-dispatch-db"
./hum build
./hum migrate --status
./hum migrate
./hum migrate --check
./hum serve
```

Open `http://127.0.0.1:4317/` and add a handoff. Restart with the same directory to keep the notes. The Docker launcher shares the private directory containing `app.sqlite` with the compiled SQLite companion; the application executable alone cannot open it. For PostgreSQL use [a native database endpoint](native.html#postgres) instead. After a conflict, read the current note; after a lost reply, do not assume the write rolled back or repeat it automatically.

## Run a hosted shared database {#start}

Use Node 24.16+ LTS or 26.1+ and the [build prerequisites](index.html#prerequisites). [Download the SQL starter](../hum-sql.tar.gz) and extract it into an empty directory:

```
mkdir shift && tar -xzf hum-sql.tar.gz -C shift && cd shift
./hum doctor
./hum build
./hum migrate
./hum serve
```

From a framework checkout, `./hum new --sql ../shift` creates the same project. To work in place, use `./hum dev examples/dispatch`. The host applies pending migrations before listening, even if you skipped the explicit migration command. The standalone starter saves its database in `.hum/data/app.sqlite`. To use a new [PostgreSQL database](postgres.html#configure) instead, run `./hum add postgres` in the starter and set `HUM_DATABASE` in the environment before migrating and serving. The two databases do not synchronize.

Open `http://127.0.0.1:4317/`. Unlike the static preview, this page works with JavaScript disabled. On a fresh database, the first three entries are examples. Create a fourth in another terminal:

```
base=http://127.0.0.1:4317/api/notes
curl -i --json '{"body":"Check the spare keys at reception."}' "$base"
curl -i -X PATCH --json '{"status":"resolved"}' "$base/4"
curl "$base"
```

Check the ID returned by the first request if you already added notes. Refresh the page and find the resolved row. Restart with `./hum serve`: the same row should still be there. Remove it with `curl -i -X DELETE "$base/4"`.

## Follow a write {#write}

`POST /notes` binds a URL-encoded form and `POST /api/notes` binds a JSON object. Both use `Draft` and the same insertion function. Only `body` is accepted. The validator trims it and requires 1–180 Unicode scalar values. Invalid form input returns the page with an editable draft and status `422`; the API gets a JSON error. A valid form redirects with `303`; the API returns the new row with `201`.

The app reserves a fresh ID and inserts the row in one [request transaction](sql.html#transactions). The board holds 32 notes. When full, adding one returns `409`. An ID is never reassigned to a later note, so a stale form cannot change a replacement row. A client can set `open` or `resolved` with `PATCH /api/notes/:id`. Only a resolved note can be removed. A successful change or deletion returns `204`.

## Change several notes or none {#batch}

`PATCH /api/notes` accepts 1–16 distinct IDs, each with a new status. Start a fresh [native](#native) or [hosted](#start) board. In a second terminal, compare the saved rows after each request:

```
base=http://127.0.0.1:4317/api/notes
curl -i -X PATCH --json '[{"id":2,"status":"resolved"},{"id":99,"status":"resolved"}]' "$base"
curl "$base"
curl -i -X PATCH --json '[{"id":2,"status":"resolved"},{"id":3,"status":"resolved"}]' "$base"
curl "$base"
```

The first request returns `409` because note 99 is missing. Note 2 stays open. The second returns `204` and both notes are resolved. The handler validates the entire array, sorts by ID to take locks in a consistent order, then calls [`execute_batch`](sql.html#pipeline). A missing row vetoes the entire transaction. Duplicate IDs or extra fields return `422` before any write.

## Share the page layout {#layout}

In `app/src/main.rt`, `Shell` implements `Layout` and borrows the current request for the navigation and account footer. `Response::page` passes the title and a one-use content function into that shell. Both the normal page and a rejected form use the same layout. A `Note` borrows a row and implements `Component` for any message type. The [views guide](views.html#parts) shows the two interfaces.

## Require an account {#access}

Local guests share one anonymous identity. For a native board, enable [machine keys](native.html#keys) or [script-free browser login](native.html#login). On the hosted board, enable [access keys](state.html#keys) or [a trusted issuer](identity.html#configure). A signed-in writer’s name comes from `req.user()`, never from the submitted JSON. All admitted users can resolve or reopen a note. Only its author or a user with the operator-assigned `moderator` role may remove it. The handler checks the current row again, independently of which buttons the browser displays. Seed and guest rows have no named owner: after enabling authentication, a moderator is needed to remove those rows.
