# From Gin and Axum to Hum

Port one route at a time. On-call is a small incident desk where a browser and an API client can change the same record. Start with the HTTP contract, then move validation, storage and rendering into Rattle.

## Run On-call without Node {#native}

On x86-64-v3 Linux, [start the prebuilt application with SQLite](platform.html#run). For the editable project on a [supported build machine](native.html#project), use the installed generator or unpack the [native incident desk](../hum-native-oncall.tar.gz) and skip the first two commands:

```sh
hum new --native --oncall incidents
cd incidents
mkdir -m 700 ../incident-state
export HUM_NATIVE_SQLITE="$(cd ../incident-state && pwd -P)"
./hum check
./hum migrate --status
./hum migrate
./hum serve
```

Open `http://127.0.0.1:4317/` and try [the HTTP workflow](#api). Native HTML forms and JSON share the routes, migrations and revision checks with the hosted app. Stop the listener before changing storage. For a private desk, [invite an operator](platform.html#invite). Native `serve_sql` also accepts [PostgreSQL](native.html#postgres). Only the hosted version below enables partial navigation.

## Run the incident desk {#start}

Use the [installed CLI](deployment.html#install) and the [build prerequisites](index.html#prerequisites). Choose a new directory. The default SQLite adapter needs Node 24.16+ LTS or 26.1+; the starter needs no npm install.

```
hum new --oncall --ci incidents
cd incidents
./hum test
HUM_VISITS=1 ./hum dev
```

Or unpack the [On-call starter](../hum-oncall.tar.gz) in an empty directory and start at `./hum test`. In the Hum repository run `HUM_VISITS=1 ./hum dev examples/oncall`. The [application source](https://github.com/Hardt-LLC/hum/blob/main/examples/oncall/src/main.rt) is `app/src/main.rt` in a generated project.

Open `http://127.0.0.1:4317/` and report **Checkout delayed** for **Payments**. Open the detail page in two tabs. Acknowledge in one, then acknowledge in the other. The second tab shows a conflict, not a second event. Choose **Review latest incident**, then **Resolve incident**. The timeline shows three revisions, newest first. Return to the queue and filter by **Resolved**.

## Exercise the same workflow over HTTP {#api}

Start a fresh report from a second terminal. Use the `id` from the first response rather than assuming the database is empty. This example uses `jq`.

```
api=http://127.0.0.1:4317/api/incidents
id=$(curl -fsS --json '{"service":"Edge","title":"Timeouts"}' "$api" | jq -er .id)
curl -i --json '{"action":"acknowledge","revision":1}' "$api/$id/transition"
curl -i --json '{"action":"acknowledge","revision":1}' "$api/$id/transition"
curl -fsS "$api/$id" | jq .
curl -i --json '{"action":"resolve","revision":2}' "$api/$id/transition"
```

The first acknowledgement returns `200` and revision 2. The repeat returns `409`; the subsequent GET still has only two timeline entries. Resolution returns revision 3. Refresh the browser to see the same data. Every tab reads on navigation, not by subscription.

`GET /api/incidents?status=open` returns up to 12 reports, newest first. If `next_before` is not null, pass it as `before` with the same filter. The cursor is exclusive. Counts in `summary` cover the whole register, not just that page. See `/docs` for the routes and `/openapi.json` for the machine-readable contract.

## Move a POST handler {#binding}

In [Gin](https://github.com/gin-gonic/gin), a handler can read JSON with `c.ShouldBindJSON(&input)`, decide how to present a binding error, call application code and write a response with `c.JSON`. In Hum, declare what the route accepts before its handler runs. These are the input and registration from On-call:

```rt app/src/main.rt
#[derive(ApiInput)]
struct Open<'a> {
    #[max_chars(100)] title: &'a str,
    #[max_chars(48)] service: &'a str,
}
```

```rt Inside main
let operations = api_routes!(app [audit(report_api_failure)]; resource "/api/incidents", id: Key;
    list ("Read the incident queue", query: Filter<'_> => Queue, queue),
    create request ("Open an incident", json: Open<'_> => Incident, create)
        errors [409 => "Conflicting opening or exhausted incident numbers"],
    get ("Read an incident and its timeline" => Detail, detail) errors [MISSING],
    action "transition" request ("Advance the incident", json: Change<'_> => Incident, transition)
        errors [MISSING, STALE],
);
app.openapi("On-call", "1.0", operations);
```

`create` takes `&mut Database`, `&Request` and `Open<'_>`. Its two strings borrow the request. On success Hum encodes its `Incident` as JSON with status `201`. Both `get` and `action` take the declared `Key`; `action "transition"` appends `/transition` to the member path and passes the key before the change. Neither PUT nor DELETE is registered: the incident history is not a replaceable or deletable record.

`MISSING` and `STALE` are `ApiFault` constants. The same fault returned through `DeskError` supplies the JSON error status and description for `/docs` and `/openapi.json`. The HTML endpoints call the same application functions but render their own pages and redirects. See [the runnable create/delete example](http.html#api-route) for a version without a database.

`audit(report_api_failure)` observes only this collection. On a server error it writes the method, registered pattern (such as `/api/incidents/:id`) and status to stderr, not an operator name or incident data. It does not add an access check or change the HTTP reply. The audit event is a dispatch observation, not the incident's transactional timeline.

Check compatibility before switching traffic. `json:` requires a JSON body, not a form. A wrong media type yields `415`, malformed JSON `400`, and a missing, unknown or invalid field `422`. Text is trimmed before its nonempty and character limits are checked. On-call also rejects embedded control characters. If an existing client expects different errors, adapt them explicitly with a [group error handler](http.html#guards). Compare sample responses as well as the schema.

## Translate the router {#routes}

`r.GET` and `c.Param("id")`
: Register `app.read("/incidents/:id", handler)` for an ordinary response or `try_read` for a fallible one. Use `req.params().u32("id")` and check the range, or declare `path: Key` with [typed inputs](http.html#binding). A read borrows shared state. A write takes a mutable borrow.
`r.Group` and middleware
: Put access checks on the group, not in a template. Use `group_layers(prefix, &bundle, register)` to reuse an ordered middleware list. A rejected request skips the handler. Pass checked values through [request context](http.html#context), not process globals.
`c.ShouldBindQuery` and `c.ShouldBindJSON`
: Use `query:` before `json:` to bind both without merging them. A member update can take `path: Key, query: Options, json: Change<'_>`; a resource supplies the key automatically. Use `form:` for form-only and `body:` for JSON or URL-encoded fields. Use [api_route!](http.html#api-route) when success is JSON; choose `typed!` or explicit request binding when success can be a page or redirect.
`c.HTML` and `c.Redirect`
: Return a `Response::page` built with a [layout and components](views.html#parts), or `Response::redirect` for a `303` to a GET after a successful form submission. Use `ui.text` for user data, never a string of interpolated HTML.

## Port a Gin group with a shared limit {#group-layers}

For `v1 := r.Group("/v1", limit)` and `staff := r.Group("/staff", signedIn, limit)`, construct the limiter once. This complete `app/src/main.rt` runs in a server starter with `./hum dev`:

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{ApiInput, Policy, Response, Router, api_routes, layers};
use hum::middleware::RateLimit;

#[derive(ApiInput)]
struct Key { id: u32 }

fn lookup(_: &(), key: Key) -> Result<u32, Response> { Ok(key.id) }

fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    let limit = layers!(rate_limit(RateLimit::new(2, 60, 32)));
    let signed_in = layers!(require(Policy::User), include(&limit));
    let ops = api_routes!(app [include(&limit)];
        (read, "/v1/items/:id", "Read item ID", path: Key => 200, u32, lookup)
            errors [429 => "Too many requests"],
    );
    app.group_layers("/staff", &signed_in, |staff| {
        staff.read("/me", |_, req| Response::text(200, req.user().unwrap()));
    });
    app.openapi("Items", "1", ops);
    app.run()
}
```

On a fresh anonymous worker, `curl -i http://127.0.0.1:4317/staff/me` returns `401` before it charges the limit. Request `/v1/items/7` three times in the same window: the first two return `200` with the JSON number `7`; the third returns `429`. `/openapi.json` stays outside both groups. With authentication enabled, one user spends the same allowance on either prefix. The same registration works with `Router<Database>` and handlers borrowing `&Database` or `&mut Database`.

## Port an Axum route {#axum}

In [Axum 0.8](https://docs.rs/axum/0.8/axum/), a transition endpoint might use `.route("/api/incidents/{id}/transition", post(advance))` with `State(pool)`, `Path(id)` and `Json(change)` extractors. The body-consuming extractor comes last. In Hum, the [resource declaration above](#binding) registers `action "transition" request` and calls this handler:

```rt app/src/main.rt
fn transition(db: &mut Database, req: &Request, key: Key, change: Change<'_>) -> Result<Incident, DeskError>
```

`State` and `Extension`
: Supply `Database::new()` to `Router::new`. Hum lends the handler a database for one transaction, not a pool to retain or clone. The optional `request` argument carries the authenticated actor. Put values checked by earlier layers in [request context](http.html#context).
`Path`, `Query` and `Json`
: For ordinary routes spell a capture `:id`, not `{id}`. Here `id: Key` binds the ID once for member routes. `Key` implements `Bind` to restrict the range. `query: Filter<'_>` on the list and `json: Change<'_>` on the action select separate sources. Borrowed request strings cannot escape into a background task; store the validated data needed by the job.
`IntoResponse` and rejections
: A typed action returns its `ApiObject` with `200`, a create returns `201`. Convert a domain error to `Response` and declare faults on the route for OpenAPI. Do not assume extraction errors match Axum's response bodies. Exercise a malformed ID, wrong media type, unknown JSON field and stale revision before moving clients.
`Router::nest`, Tower layers and async work
: A [route group](http.html#guards) scopes membership checks. Return the denial from the layer; in Gin, aborting the chain does not by itself return from your current handler. Hum handlers run synchronously. Put long-running work in [SQL jobs](jobs.html#native), not in a request holding the writer.

Export the contract with `./hum openapi` and compare the path, status codes and response bodies. Rehearse the [conflicting write](#api) on an isolated database. Never shadow a live POST to both services: one transition must create one event.

## Rehearse a cutover without replaying writes {#cutover}

Take the existing Gin `POST /api/incidents/:id/transition` or Axum `post(advance)` contract. Before changing the client, check which failures happen **before** your handler. In Gin, `ShouldBindJSON` returns an error to the handler; return immediately after writing a rejection. Axum extracts `Path` before the final `Json` argument. Hum binds the member key before the action body. Use a bad ID **and** an invalid body in one test so the order is observable.

Run this Bash block with `curl` and `jq` against a disposable, anonymous [On-call service](#native). It creates one incident. If comparing an existing implementation, use a different empty database for each run and map the base URL to that service. Never point it at live traffic.

```sh
(
  set -euo pipefail
  api=http://127.0.0.1:4317/api/incidents
  id=$(curl -fsS --json '{"title":"Cutover check","service":"Payments"}' "$api" | jq -er .id)
  turn="$api/$id/transition"
  expect() {
    local want=$1 got
    shift
    got=$(curl -sS -o /dev/null -w '%{http_code}' "$@")
    if [[ $got != "$want" ]]; then echo "Expected $want, got $got" >&2; return 1; fi
  }
  expect 400 --json '{}' "$api/0/transition"
  expect 415 -d 'action=acknowledge&revision=1' "$turn"
  expect 422 --json '{"action":"acknowledge","revision":1,"actor":"other"}' "$turn"
  body='{"action":"acknowledge","revision":1}'
  expect 200 --json "$body" "$turn"
  expect 409 --json "$body" "$turn"
  curl -fsS "$api/$id" | jq -e '
    .incident.status == "acknowledged" and .incident.revision == 2 and
    [.timeline[].revision] == [2, 1]'
)
```

The last read matters more than the `409` alone: it rules out a second event and confirms that rejected requests did not advance the record. Compare the response fields your client consumes as well as its error handling. [Check the exported OpenAPI contract](platform.html#pack) in the build. If a response is lost during cutover, read the current revision before deciding whether to send a new command.

## Keep the write and its history together {#transactions}

`app.run_sql(MIGRATIONS)` gives each request a transaction. Opening a report increments a sequence, inserts the incident and records the first event. Acknowledgement and resolution condition the update on **ID, current status and revision**. The handler checks the affected count before appending a timeline entry. A missing incident yields `404`; an existing incident with an unavailable transition yields `409`.

An event insert failure rolls back the update, including the number allocated for a new report. The event actor comes from `req.user()`, not an `actor` field in JSON. In the local anonymous demo it is null. [Require credentials](state.html#keys) before sharing the desk. Every admitted operator can update every incident; the example does not implement tenant isolation.

For PostgreSQL, generate with `--oncall --postgres`, install the adapter with `npm ci --prefix host --ignore-scripts`, and configure [a dedicated database](postgres.html#configure). To exercise simultaneous writers in the tests, set `HUM_TEST_ONCALL` to a **different, empty disposable database**. Never run tests against application data. A transaction conflict can require a fresh read. A lost response is not proof of rollback: check the register before submitting again.

## Port an access review {#tenants}

For a private service, compare [Roster](roster.html#isolation) rather than On-call. Take one operation: an owner changes a teammate from reviewer to editor.

**Gin or Axum.** Authentication middleware can establish the caller. A route group, extractor or extension alone cannot make a previously fetched role current at commit time. Keep the membership lookup, conditional update and audit insert in one database transaction. Pass the same transaction handle to each repository method; do not fall back to the pool mid-request.

**Django.** A useful starting point is [an atomic block](https://docs.djangoproject.com/en/5.2/topics/db/transactions/#controlling-transactions-explicitly) around an organization-scoped lookup, a revision-filtered update and an audit insert. A user’s global model permissions are not the same as their membership in one organization. Do not catch a database failure inside the block and return a success response.

**Hum.** The SQL handler receives one `&mut Database`. Roster reads the authenticated subject, scopes the lookup, advances the organization revision and requires one changed membership row before writing the event. A failed event insert rolls back the grant. This is application policy, not automatic row-level security. Test a foreign organization, an editor attempting a grant and a repeated revision before moving clients.

## Add partial navigation last {#visits}

Run `./hum dev` without the environment variable first. Native links, filters and forms work without JavaScript. The HTML form binds the same `Open` type as the API, calls `create`, then redirects to the incident. On a validation error the server returns an editable draft and a [labeled field error](views.html#input-field).

With `HUM_VISITS=1`, the hosted app serves one external module. `Shell` marks the desk with `.region("feed")`; links and forms opt in with `.visit("feed")`. Hum fetches complete pages but replaces only the matching region. The masthead stays mounted. Filters and pagination target the smaller `register` region, leaving an unfinished report intact while you check for duplicates. Controls inside a replaced region are recreated, so keep independent drafts outside it. See [region visits](views.html#visits) for history, focus and failed submissions.
