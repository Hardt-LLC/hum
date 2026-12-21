# From Gin to Hum

Port one route at a time. On-call is a small incident desk where a browser and an API client can change the same record. Start with the HTTP contract, then move validation, storage and rendering into Rattle.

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
let mut operations = Vec::new();
app.group("/api/incidents", |api| {
    operations = api_routes!(api;
        (read, "/", "Read the incident queue", query: Filter<'_> => 200, Queue, queue),
        (post, "/", "Open an incident", request, json: Open<'_> => 201, Incident, create)
            errors [409 => "Conflicting opening or exhausted incident numbers"],
        (read, "/:id", "Read an incident and its timeline", path: Key => 200, Detail, detail)
            errors [404 => "Incident not found"],
        (post, "/:id/transition", "Advance the incident", request, path: Key, json: Change<'_> => 200, Incident, transition)
            errors [404 => "Incident not found", 409 => "Stale revision or unavailable action"],
    );
});
app.openapi("On-call", "1.0", operations);
```

`create` takes `&mut Database`, `&Request` and `Open<'_>`. Its two strings borrow the request. It returns `Result<Incident, Response>`, not a partially written connection. `Incident` derives `ApiObject`. On success, Hum encodes it as JSON with status `201`. `transition` returns a domain error instead: `From<DeskError> for Response` maps it to the wire response, while `errors` documents the additional statuses. `/docs` and `/openapi.json` use the prefixed paths from these same declarations. The HTML endpoints call the same application functions but render their own pages and redirects. See [the complete minimal handler](http.html#api-route) for a version without a database.

Check compatibility before switching traffic. `json:` requires a JSON body, not a form. A wrong media type yields `415`, malformed JSON `400`, and a missing, unknown or invalid field `422`. Text is trimmed before its nonempty and character limits are checked. On-call also rejects embedded control characters. If an existing client expects different errors, adapt them explicitly with a [group error handler](http.html#guards). Compare sample responses as well as the schema.

## Translate the router {#routes}

`r.GET` and `c.Param("id")`
: Register `app.read("/incidents/:id", handler)` for an ordinary response or `try_read` for a fallible one. Use `req.params().u32("id")` and check the range, or declare `path: Key` with [typed inputs](http.html#binding). A read borrows shared state. A write takes a mutable borrow.
`r.Group` and middleware
: Use `app.group` or `app.group_with`. Put access checks on the group, not in a template. A rejected request returns a response before the handler runs. Pass checked values through [request context](http.html#context), not process globals.
`c.ShouldBindQuery` and `c.ShouldBindJSON`
: Choose `query:`, `json:`, `form:` or `body:`. The last accepts both JSON and URL-encoded fields. Use [api_route!](openapi.html#api-route) when success is JSON; choose `typed!` or explicit request binding when success can be a page or redirect.
`c.HTML` and `c.Redirect`
: Return a `Response::page` built with a [layout and components](views.html#parts), or `Response::redirect` for a `303` to a GET after a successful form submission. Use `ui.text` for user data, never a string of interpolated HTML.

## Keep the write and its history together {#transactions}

`app.run_sql(MIGRATIONS)` gives each request a transaction. Opening a report increments a sequence, inserts the incident and records the first event. Acknowledgement and resolution condition the update on **ID, current status and revision**. The handler checks the affected count before appending a timeline entry. A missing incident yields `404`; an existing incident with an unavailable transition yields `409`.

An event insert failure rolls back the update, including the number allocated for a new report. The event actor comes from `req.user()`, not an `actor` field in JSON. In the local anonymous demo it is null. [Require credentials](state.html#keys) before sharing the desk. Every admitted operator can update every incident; the example does not implement tenant isolation.

For PostgreSQL, generate with `--oncall --postgres`, install the adapter with `npm ci --prefix host --ignore-scripts`, and configure [a dedicated database](postgres.html#configure). To exercise simultaneous writers in the tests, set `HUM_TEST_ONCALL` to a **different, empty disposable database**. Never run tests against application data. A transaction conflict can require a fresh read. A lost response is not proof of rollback: check the register before submitting again.

## Add partial navigation last {#visits}

Run `./hum dev` without the environment variable first. Native links, filters and forms work without JavaScript. The HTML form binds the same `Open` type as the API, calls `create`, then redirects to the incident. On a validation error the server returns an editable draft and a [labeled field error](views.html#input-field).

With `HUM_VISITS=1`, the hosted app serves one external module. `Shell` marks the desk with `.region("feed")`; links and forms opt in with `.visit("feed")`. Hum fetches complete pages but replaces only the matching region. The masthead stays mounted. Filters and pagination target the smaller `register` region, leaving an unfinished report intact while you check for duplicates. Controls inside a replaced region are recreated, so keep independent drafts outside it. See [region visits](views.html#visits) for history, focus and failed submissions.
