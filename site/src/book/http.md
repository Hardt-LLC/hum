# Websites and APIs

Serve a web page and a JSON API from one Rattle program. Add a task in a browser, read it with curl, then change it without opening the page.

## Start a server {#start}

**Without Node.js:** [create a native board](native.html#project) with `hum new --native --server board` or [download it](../hum-native-server.tar.gz). Run `./hum dev` there and try the same form and JSON calls below. The native board is in memory unless you configure [a snapshot](native.html#store). The rest of this walkthrough uses the hosted SQLite starter.

Check the [build prerequisites](index.html#prerequisites). [Download the server starter](../hum-server.tar.gz) and unpack it in an empty directory:

```
mkdir board && tar -xzf hum-server.tar.gz -C board
cd board
./hum dev
```

From a full Hum checkout, use `./hum new --server ../board` instead of unpacking the archive. Or run the same example in place with `./hum dev examples/server`.

Open `http://127.0.0.1:4317/` and add **Check the links**. Select **View JSON**. On a fresh server, the new task has ID 3. In a second terminal, read it and mark it complete:

```
base=http://127.0.0.1:4317
curl -i "$base/api/tasks/3"
curl -i -X PATCH --json '{"done":true}' "$base/api/tasks/3"
curl -i "$base/api/tasks?state=open"
```

Reload the home page. **Check the links** is crossed out. The browser and curl share the same list. Create another task, then delete the one you just finished:

```
curl -i --json '{"title":"Publish the guide"}' "$base/api/tasks"
curl -i -X DELETE "$base/api/tasks/3"
curl -i "$base/api/tasks/3"
```

The responses are `201 Created`, `204 No Content`, then `404 Not Found`. Stop the server and run `./hum serve` in the starter. The new task is still there and task 3 is still gone. The board holds up to 100 tasks in [SQLite](state.html#restart).

> The starter shares one board with everyone who can reach it. [Enable access keys](state.html#keys) to require sign-in. Keep development on loopback. Hum and Rattle are experimental. Use only trusted code, users and build caches.

## Write a handler {#handler}

Here’s a complete smaller app. Replace `app/src/main.rt` in a starter and run `./hum dev`. Visit `/` or request `/api/hello/Ada`.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Json, Request, Response, Router, Tag};

fn home(_: &(), _: &Request) -> Response {
    Response::html(200, "Hello", |ui| {
        ui.el(Tag::H1).text("Hello");
        ui.el(Tag::A).href("/api/hello/Ada").text("Read as JSON");
    })
}

fn hello(_: &(), req: &Request) -> Response {
    let name = req.params().single("name").unwrap();
    Response::json(200, Json::object(vec![
        ("hello", Json::string(name)),
    ]))
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    app.read("/", home);
    app.read("/api/hello/:name", hello);
    app.run()
}
```

`Router::new(())` needs no shared data. The [task server](https://github.com/Hardt-LLC/hum/blob/main/examples/server/src/main.rt) passes a `Board` instead. A `read` handler borrows `&Board`. A write handler takes `&mut Board`. Both borrow `&Request` for one call and return one `Response`. Store owned values if they need to survive the call.

To dispatch a request without a listener, call `app.handle("GET", "/api/hello/Ada", "", "")` before `run`. The last two arguments are the bare media type and body. Inspect `status()`, `body()`, `allow()` and `location()` on the response. For HTML, `body()` is the page fragment before the host adds the document shell.

## Test a running app {#testing}

For an end-to-end test, run `./hum test` in a server starter. It builds the current app and runs `tests/board.test.mjs`. To rerun a test against the last build, use `node --test tests/board.test.mjs`. Change the tests when replacing the starter routes. Here is a second test you can save as `tests/validation.test.mjs`:

```
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

test('duplicate titles do not create a task', async t => {
  const client = await testClient(t);
  const reply = await client.form('/tasks', [['title', 'A'], ['title', 'B']]);
  assert.equal(reply.status, 422);
  const created = await client.json('POST', '/api/tasks', {title: 'First new task'});
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.id, 3);
  const read = await client.request(`/api/tasks/${task.id}`);
  assert.deepEqual(await read.json(), task);
});
```

Each client starts a real worker on a private loopback port, uses a separate in-memory database by default and drains the host when the Node test ends. A successful form redirect returns a `303` response, not the destination. Inspect `headers.get('location')` and request the destination explicitly. The helpers return Fetch responses and do not retain cookies.

`request(target, init)` accepts an encoded local target and Fetch options. `json(method, target, value, init)` sets the JSON type and body. `form(target, fields, init)` submits a POST with ordered URL-encoded fields. Use `client.origin` for browser tests. In a full checkout the default app is `examples/server`; pass `testClient(t, {pkg: 'examples/catalog'})` to use another build. A starter defaults to `app`. If you override `database`, choose a separate disposable database: the test runs real migrations and writes.

## Choose a route {#routes}

Register `read`, `get`, `post`, `put`, `patch` or `delete` with a pattern and a handler returning `Response`. For a handler returning `Result<Response, Response>`, use `try_read`, `try_post`, `try_put`, `try_patch` or `try_delete`. Both forms use the same route table. Use `read` or `try_read` for GET: they borrow `&State` and work on a [stored router](state.html#readers). The older `get` takes `&mut State` and is not accepted for stored reads.

Use `/` for the root. A `:name` captures one nonempty path segment. Names contain ASCII letters, digits or underscores and must be unique within the pattern. Use at most 31 segments. There are no wildcards or automatic trailing-slash redirects.

Hum compares paths for the requested method. A literal wins over a capture at the first differing segment, regardless of registration order. `GET /posts/top` can coexist with `GET /posts/:id`. A second `GET /posts/:name` would be ambiguous and fails at registration.

- `HEAD` runs the GET handler and the host suppresses the body. Keep GET handlers free of mutations.
- `OPTIONS` returns `204` and an `Allow` header for a known path. A different unsupported method gets `405` and the same header. An unknown path gets `404`.
- The host reserves `/app.css`, `/healthz` and `/readyz`. Opting into a [page module](streams.html#relay) reserves `/app.js`. Access keys, [local accounts](fieldnotes.html#accounts) and [identity providers](identity.html) reserve `/_hum/session`. Browser authorization also reserves `/_hum/callback`. [Metrics](operations.html) reserve `/_hum/metrics`, and an optional [static directory](files.html#static) reserves `/static/`.

The [Rattle contracts](dispatch.html#routes) check how each segment extends the rank and how the router chooses a higher-ranked match for the requested method. They do not prove the pattern parser, authorization or any handler correct. To share the routes with a client, [publish an OpenAPI reference](openapi.html).

## Read a request {#request}

`req.method()` and `req.path()`
: The original method and the decoded path without its query. The raw request target is limited to 4,096 bytes. [URL decoding rules](routing.html#limits) also apply here.
`req.params()` and `req.query()`
: Separate ordered fields. For `/api/tasks/3?id=7`, `req.params().u32("id")` returns `Some(3)`. Query values never override captures.
`req.form()`
: URL-encoded form fields. Use `single`, `text` or `u32` to reject repeated names. Form values can include line breaks and tabs. Queries and forms each allow up to 64 fields.
`req.json()`
: A parsed `Json`. Use `get("title").and_then(Json::as_str)` for a string, `as_bool` for a boolean or `as_u32` for an unsigned integer literal. No string or number coercion. Duplicate decoded keys and more than 32 nested containers are rejected.
`req.text()`
: The `text/plain` body, without trimming.
`req.context()`
: Values supplied by [application middleware](#context) for this request only. No headers, query parameters or body fields are copied into it automatically.
`req.user()`
: The ID authenticated by the [private proxy](deployment.html#release), a [key or a session](state.html#keys), or `None` on an anonymous local server. A client-supplied identity header does not sign a user in.
`req.can_manage(owner, role)`
: True for an authenticated owner or a principal with this exact role. Compare the full stored principal, not a display name.
`req.can_publish(owner, role, published, revision, expected)`
: Also requires an unpublished row, matching positive revisions and room for a signed 32-bit increment. Use the same preconditions in the [database update](fieldnotes.html#conflicts).

Except for [binary or multipart uploads](files.html), a body must be UTF-8, at most 65,536 bytes and uncompressed. GET, HEAD and OPTIONS take no body. For writes use `application/json`, `application/x-www-form-urlencoded` or `text/plain`. A malformed body gets `400`, an oversized one `413`, and an unsupported encoding or nonempty media type outside that list `415`. Check the expected type and validate fields before mutating state. The task API uses `422` for a well-formed document with an invalid title or status.

## Bind a request to a type {#binding}

The starter uses one type for both `POST /api/tasks` and the native `POST /tasks` form. `ApiInput` derives the binding and its [OpenAPI schema](openapi.html#operations). The trimmed title borrows the request; the board copies it only after validation succeeds.

```rt A shared input type
#![dialect(Rust)]

use hum::ApiInput;

#[derive(ApiInput)]
struct NewTask<'a> {
    #[max_chars(100)]
    title: &'a str,
}
```

Use `typed!` at registration to choose where each handler argument comes from. For a runnable example, put `NewTask` above and the following code in `app/src/main.rt` of a server starter. The API and form share the same handler; the group decides how to show a duplicate to someone submitting a form.

```rt Create by body; find by query
use hum::{HttpResult, Request, Response, Router, typed};

struct Duplicate;
impl From<Duplicate> for Response {
    fn from(_: Duplicate) -> Response { Response::error(409, "Task already exists") }
}

fn add_task(titles: &mut Vec<String>, task: NewTask<'_>) -> HttpResult<Duplicate> {
    if titles.iter().any(|title| title.as_str() == task.title) {
        return Err(Duplicate);
    }
    titles.push(task.title.to_string());
    Ok(Response::text(201, task.title))
}

fn find_task(titles: &Vec<String>, search: NewTask<'_>) -> HttpResult {
    let title = titles.iter().find(|title| title.as_str() == search.title)
        .ok_or_else(|| Response::error(404, "Task not found"))?;
    Ok(Response::text(200, title))
}

fn form_fault(_: &Vec<String>, req: &Request, fault: &Response) -> Option<Response> {
    if req.form().is_none() || fault.status() != 409 { return None; }
    Some(Response::html(409, "Duplicate task", |ui| ui.text("Choose a different title.")))
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Vec::<String>::new());
    app.group_with("/tasks", |tasks| tasks.on_error(form_fault), |tasks| {
        tasks.post("/", typed!(add_task; body));
        tasks.read("/", typed!(find_task; query));
    });
    app.run()
}
```

Run `./hum dev` and try the same title in both formats:

```
base=http://127.0.0.1:4317/tasks
curl -i --json '{"title":"Review"}' "$base"       # 201, plain text
curl -i --data-urlencode 'title=Review' "$base"  # 409, HTML
curl -i --json '{"title":"Review"}' "$base"       # 409, JSON
curl -i "$base?title=Review"                      # 200, still only one task
```

After guards pass, Hum binds the listed arguments in order. The first binding error skips the handler. Successes and errors pass through the same response middleware. Returning an error does not undo changes made by a handler to an in-memory model.

Use `path` for captures, `query` for URL queries, `json` or `form` for exactly one format, or `body` for either format. Sources never merge. `typed!(replace; path, json)`, as used in the [records API](sql.html#records), calls `replace(state, key, edit)` only after both types validate. Add `request` as an argument when a handler also needs `&Request`, for example to check the authenticated principal. A handler returns `Response`, `HttpResult` (`Result<Response, Response>`), or `HttpResult<MyError>` with `From<MyError> for Response` to define the client-safe error once.

Malformed JSON or URL encoding gets `400`. Binding errors get `400` for path or query and `422` for a parsed body. Field errors name the `field` and explain the `error` without copying the submitted value. Plain text and upload metadata are not JSON objects or forms: a body binder rejects them with `415`. The explicit `req.bind_params()`, `bind_query()`, `bind_json()`, `bind_form()` and `bind_body()` methods remain available in ordinary handlers.

For a nested JSON object you already parsed, `let row: NewTask<'_> = value.bind()?;` uses the same binder as `req.bind_json()`. It borrows from this `&Json` only; fields on a parent object cannot supply a missing value. In a batch, validate every row before changing in-memory state. A non-object or invalid row gets `422`.

An `ApiInput` rejects unknown fields. All fields are required except `Option<T>`; an explicit JSON `null` still fails. Use `Vec<T>` for a JSON array or a repeated form/query name. For application-specific parsing or validation, implement `Bind<'a>` by hand. Its `bind(fields: Fields<'a>) -> Result<Self, Invalid>` method has these building blocks:

`fields.only(&["title"])`
: Reject unknown fields. This check does not require the listed fields to be present.
`fields.string("key")`
: Require exactly one string without trimming or coercion. Validate its bytes before using it as an identifier.
`fields.text("title", 100)`
: Require exactly one nonempty string after trimming, up to 100 Unicode scalar values.
`fields.u32("page", 1, 50)`
: Require an integer within inclusive bounds. Padded decimals and JSON strings are not integers.
`fields.boolean("done")`
: Require a JSON boolean, or exactly `true` or `false` in a form, query or path.
`fields.optional_u32("page", 1, 50)?.unwrap_or(1)`
: Use a default only when the field is absent. `optional_string`, `optional_text`, `optional_u32` and `optional_boolean` take the same arguments as their required counterparts and return `Result<Option<T>, Invalid>`. An empty string is valid for `optional_string`, not `optional_text`. Duplicate scalar names, explicit JSON `null` and out-of-range values still fail.
`fields.has("page")`
: Test for an optional field before validating it. A repeated field or an explicit JSON `null` is present, not a default. Return `Invalid::new("page", "Page out of range")` for an application-specific rule.

## Declare a JSON endpoint once {#api-route}

Use `api_routes!` to declare a collection and its member key once. Each operation registers a handler and contributes to the OpenAPI document: the input type controls binding and the request schema; the output type controls JSON encoding and the response schema.

Run `hum new --server labels` and `cd labels`, then replace `app/src/main.rt` with the following program. All current starters enable `const_eval = True` in the `rattle_binary` rule in `app/BUILD.bazel`. If your own rule omits it, add it before calling `ApiFault::new` in a constant.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{ApiFault, ApiInput, ApiObject, Router, api_routes};

#[derive(ApiInput)]
struct Draft<'a> { #[max_chars(40)] name: &'a str, urgent: Option<bool> }

#[derive(ApiObject)]
struct Label<'a> { name: &'a str, urgent: bool }

#[derive(ApiInput)]
struct Key<'a> { name: &'a str }

const EXISTS: ApiFault = ApiFault::new(409, "Label exists");
const MISSING: ApiFault = ApiFault::new(404, "Label not found");

fn label<'a>(names: &mut Vec<String>, input: Draft<'a>) -> Result<Label<'a>, ApiFault> {
    if !input.name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(ApiFault::new(422, "Use letters, digits or hyphens for a label name"));
    }
    if names.iter().any(|name| name.as_str() == input.name) { return Err(EXISTS); }
    names.push(input.name.to_string());
    Ok(Label { name: input.name, urgent: input.urgent.unwrap_or(false) })
}

fn remove(names: &mut Vec<String>, key: Key<'_>) -> Result<(), ApiFault> {
    let index = names.iter().position(|name| name.as_str() == key.name).ok_or(MISSING)?;
    names.swap_remove(index);
    Ok(())
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Vec::<String>::new());
    let ops = api_routes!(app; resource "/labels", name: Key<'_>;
        create ("Make a label", body: Draft<'_> => Label<'_>, label) errors [EXISTS],
        delete ("Remove a label", remove) errors [MISSING],
    );
    app.openapi("Labels", "1", ops);
    app.run()
}
```

Run `./hum dev`, then `curl -i --data-urlencode 'name= Review ' http://127.0.0.1:4317/labels`. The result is `201` with `{"name":"Review","urgent":false}`. Run it again for a `409` with `{"error":"Label exists"}`. Repeating the field within a single request instead gives `422` before the handler runs. Run `curl -i -X DELETE http://127.0.0.1:4317/labels/Review` twice: first `204` with no body, then `404` with `{"error":"Label not found"}`. Visit `/docs` or `/openapi.json` to see these same contracts.

**Resource operations.** Use a literal collection path without a trailing slash. The identifier after it names the capture; its key type must bind that capture. With `resource "/labels", name: Key<'_>;`, the available declarations are:

`list` and `get`
: GET `/labels` and `/labels/:name`, respectively, returning JSON with `200`. Add `query: Filter<'_>` for a typed query, or omit it. `get` passes the key before any query.
`create`, `update` and `replace`
: POST the collection (`201`), PATCH a member (`200`), or PUT a member (`200`). Specify one `json:`, `form:` or `body:` input. You can put `query: Filter` before that input on these writes and on named actions. For example, `update ("Edit", query: Options, json: Edit<'_> => Label<'_>, edit)` calls `edit(state, key, options, input)`.
`delete`
: DELETE a member. The handler returns `Result<(), E>`; success is `204` with neither a response body nor an OpenAPI content schema.
`action "archive"`
: POST `/labels/:name/archive` with a typed input, returning `200` JSON. Add `request` before the parentheses on any operation to receive `&Request` immediately after the state. [On-call](gin.html#binding) uses this for incident transitions.

Pass the resulting `Vec<ApiOperation>` to `app.openapi`, or extend another group's operation list. Registration rejects duplicate method/path combinations and a key schema that does not match the captures. Hum documents `400` for malformed requests or invalid parameters, and `413`, `415` and `422` for operations with a bound body. Use `errors [MISSING, EXISTS]` for additional public JSON faults, or `errors [409 => "Conflict"]` when several causes share a status. Do not repeat a status already documented on that operation. Listing an error documents it; it does not restrict which errors the handler can return.

**Middleware for one collection.** Put the layers in brackets after the router. This works with either resource or parenthesized entries. Register public reads separately when only the writes need a check:

```rt Protect the edit collection
let editors = hum::layers!(require(hum::Policy::AnyRole(&["editor"])));
let edits = api_routes!(app [include(&editors)];
    errors [401 => "Authentication required", 403 => "Forbidden"];
    resource "/labels", name: Key<'_>;
    create ("Make a label", body: Draft<'_> => Label<'_>, label) errors [EXISTS],
    delete ("Remove a label", remove) errors [MISSING],
);
```

Only the methods listed in `edits` inherit `editors`; a separately registered GET at `/labels` does not. This does not add a path prefix. Inside a group, the group's prefix and layers still apply. Bracketed layers enter left to right, before typed binding, and unwind in reverse.

Put `errors [...]` before the resource or parenthesized declarations to document the same faults on every operation in the collection. Here both writes advertise `401` and `403`, but only creation advertises `EXISTS`. A shared status must not duplicate an automatic or operation-specific status. The list describes responses; the policy still enforces access.

For custom statuses or non-resource layouts, the existing `api_route!` and `api_routes!(app; (declaration), ...)` forms remain available. The general call is `api_route!(app, method, pattern, summary, sources => status, Output, handler)`. Choose one of these source lists:

`read`
: `query: Search<'_>`, `path: Key`, or `path: Key, query: Search<'_>`.
`post`, `put`, `patch`
: One `json: Edit<'_>`, `form: Edit<'_>`, or `body: Edit<'_>`. Optionally put `path: Key`, `query: Options`, or both (path first) before it.
`delete`
: `path: Key`. For a mutation returning `Result<(), E>`, write `=> no_content, handler` instead of a JSON status and type. Hum sends an empty `204`, not the JSON value `null`.

The first handler argument is `&State` for `read`, `&mut State` for writes. To inspect identity or middleware context, put `request,` before the sources: `api_route!(app, patch, "/items/:id", "Edit", request, path: Key, json: Edit<'_> => 200, Item, edit)` calls `edit(state, req, key, input)`. Without `request,` it calls `edit(state, key, input)`. Handlers return `Result<Output, E>`. Use `Response` directly or implement `From<E> for Response` to choose the error status, body and kind. The optional `errors` list documents additional JSON `ApiError` responses; it does not change dispatch. Use `typed!` for other source combinations, HTML or redirects.

For `PATCH /items/7?revision=2` with `{"title":"Renamed"}`, declare `path: Key, query: ExpectedRevision, json: Edit<'_>`. OpenAPI describes `id` as a path parameter, `revision` as a query parameter and only `Edit` as the JSON body. After the transport has parsed the request and entry checks pass, binding runs in that order. A bad ID wins over a bad revision; a missing or repeated scalar revision returns `400` even if the parsed body is also missing its title. Putting `revision` in the JSON cannot supply the query parameter. With valid parameters, an invalid body field returns `422`. None of these rejections invokes the handler. Malformed JSON is a parsing error (`400`), not a field-binding error.

When upgrading from alpha.19, check handlers generic over the error type. The macros no longer assume that every error is a `Response`. If inference cannot pick `E` for a `Result<Item, E>` handler, pass `lookup::<Response>` instead of `lookup`. Functions with a concrete error type need no annotation.

## Return a page or data {#responses}

`Response::html(status, title, render)` gives the render function a `&mut Page`. Use the same [elements and escaping](views.html) as in an interactive view. HTTP pages contain no live session token or Hum script. Link to a real path with `.href("/tasks")`, not `ui.link("/tasks")`, which creates a [fragment link](routing.html).

```rt Inside a page
ui.post("/tasks").with(|ui| {
    ui.el(Tag::Input).attr(Attr::Name, "title").label("New task").empty();
    ui.el(Tag::Button).text("Add task");
});
```

After accepting a form, return `Response::redirect("/")`. The browser follows the `303` with a GET, so refresh won’t submit again. Use a local path, not a host or a scheme. On failure render the page with the draft and an explanation.

Use `Response::json(status, value)` for data, `Response::error(status, message)` for a JSON object with an `error` field, `Response::text(status, text)` for plain text or `Response::empty(204)` when there’s no representation. Build values with `Json::object`, `Json::Array`, `Json::string`, `Json::u32`, `Json::Bool` and `Json::Null`. `Json::parse` and `encode` also work outside a handler.

For a JSON batch that someone will paste into a form, `Response::json_for_form(status, value)` escapes control characters that would otherwise be rejected by the form decoder. The [admin transfer screen](first-app.html#admin) uses this for exports. JSON clients get the same values after parsing.

The response must fit in a 2 MiB worker frame, including JSON escaping, metadata and any [snapshot](state.html#commit). An oversized reply becomes a `500` error. A stored router rolls the model back. `run()` does not.

## Keep private fields out of JSON {#private-fields}

Start with the fields the caller is allowed to see. Select just those columns and build a small response object. Don’t send a complete account record and rely on the browser to hide parts of it.

Hum also removes reserved field names from `Response::json`, `Response::json_for_form` and typed JSON routes. It omits the whole field, not just its value, on success and on error. This applies inside objects and arrays, including SQL result rows, on hosted and native servers. A field hidden from a member is also omitted for the owner.

```rt A nested response
let row = Json::object(vec![
    ("id", Json::u32(7)),
    ("internal_notes", Json::string("Sample staff note")),
    ("accessToken", Json::string("Test marker")),
]);
Response::json(200, Json::object(vec![("items", Json::Array(vec![row]))]))
```

The client receives `{"items":[{"id":7}]}`. An object with no public fields becomes `{}`; array positions stay the same.

**Which names?** Hum checks decoded ASCII words, ignoring case and recognizing separators and camel case. For example, `access_token`, `Access-Token` and `accessToken` all contain the word `token`. `tokenizer` does not. Use `internal_` for your own private fields, including names in another language.

- Credential words include `password`, `passwd`, `pwd`, `passphrase`, `passcode`, `token`, `tokens`, `secret`, `secrets`, `credential`, `credentials`, `jwt`, `bearer`, `authorization`, `cookie`, `cookies`, `csrf`, `xsrf`, `otp` and `totp`. Common combinations include `passwordHash`, `api_key`, `access_key`, `auth_key`, `signing_key`, `session_key` and `session_id`.
- Management words include `private`, `internal`, `admin`, `superuser` and `delegated`. `is_staff` and `staff_only` are also reserved. The field `role` is not reserved; only return it when authorized.
- When upgrading, check response contracts and exports for these names. Even a count named `token_count` is omitted. [OpenAPI](openapi.html#api-route) excludes hidden response properties from both the field list and required names. Requests, stored values and `Json::encode()` keep their original data.

**This is a name check, not a scan of the contents.** A password copied into `message`, a top-level string or an ordinary list of strings will still be sent. HTML, text, files, logs and channel messages are separate outputs. Test each one with dummy values. Do not bypass the check by renaming a secret or returning pre-encoded JSON as text.

## Group routes and apply middleware {#guards}

Use `routes!` to give each path its methods and optional middleware. Import `hum::routes` and call it inside `main` or an existing group:

```rt Scope a policy to one registration
routes!(app;
    "/" => { read: home },
    "/api/tasks" => { read: list },
    "/api/tasks" [require(Policy::Session)] => { post: create },
    "/api/tasks/:id" => { read: read, patch: update, delete: remove },
);
```

Each entry opens its own scope, even when two entries name the same path. Here the session policy protects only creation. Use `guard(check)` or `middleware(before, after)` in the brackets, in registration order. Enclosing policies still apply. `read` borrows shared state, `post` can mutate it, and `try_read` or `try_post` can return a fallible response. Use [api_routes!](#api-route) when you also want typed binding and OpenAPI annotations.

A group prefixes its routes and can nest other groups. The child `/` means the group root: the first route below is `GET /api/tasks`, not `GET /api/tasks/`. Parameters in the prefix are available through `req.params()`.

```rt A protected group
app.group("/api/tasks", |tasks| {
    tasks.middleware(require_user, hide_missing);
    tasks.read("/", list);
    tasks.read("/:id", read);
    tasks.post("/", create);
});
```

Use `guard(require_user)` for an entry check alone, or `middleware(before, after)` to transform a response too. To protect only some routes without changing siblings, use `guarded_group(prefix, guard, register)`. Here anyone can list tasks, but only signed-in users can create one at the same path:

```rt Guard only writes
app.read("/api/tasks", list);
app.guarded_group("/api/tasks", require_user, |tasks| {
    tasks.post("/", create);
});
```

Use `layers!` when several groups need the same middleware. A bundle is a value: name it, include it at a chosen position in another bundle, or mount it more than once. For example, both groups below charge the same verified-user quota, but only editors can reach the second group's handlers:

```rt Share a quota between route modules
use hum::{Policy, layers};
use hum::middleware::RateLimit;

let signed_in = layers!(require(Policy::User), rate_limit(RateLimit::new(20, 60, 128)));
let editors = layers!(include(&signed_in), require(Policy::AnyRole(&["editor"])));
app.group_layers("/account", &signed_in, account_routes);
app.group_layers("/edits", &editors, edit_routes);
```

`layers!` accepts `require`, `rate_limit`, `guard`, `provide`, `provide_route`, `middleware(before, after)`, `after`, `on_error`, `audit` and `include`. Its arguments are evaluated when the bundle is built. Including it copies the registrations, not the quota counters; construct a new `RateLimit` for a separate budget. Context values are derived anew on each request. `after` runs only if entry reached its position; an `audit` observes matched dispatches even when an earlier layer denies entry. Nothing from a group leaks into sibling routes. Use `r.include(&bundle)` to insert it in an existing scope, or `app.include(&bundle)` at the root to cover all routes. Write `Layers<Database>` or `Layers<MyState>` when returning a bundle from a function; the state need not implement `Clone`.

`scope` and the group methods return the registration callback's result. For a typed API, return `api_routes!(...)` directly and pass the resulting operations to `app.openapi` at the root. See the [runnable Gin migration](gin.html#group-layers).

For a module that already has a registration function, `group_with(prefix, configure, register)` runs **both** callbacks in one group, in that order. For example, `app.group_with("/records", |r| r.require(Policy::User), routes)` mounts the [records API](sql.html#records) for authenticated callers only. Import `hum::Policy`. Use a named `configure` function when several modules share the same checks or error format. Neither the policy nor the prefix affects later siblings.

The guard applies to every registration inside the callback, including nested groups. This pair of functions requires an identity and avoids disclosing which record was missing when used together as middleware:

```rt A guard for the task server
fn require_user(_: &Board, req: &Request) -> Option<Response> {
    if req.user().is_none() {
        return Some(Response::error(403, "Sign in first"));
    }
    None
}

fn hide_missing(_: &Board, _: &Request, response: Response) -> Response {
    if response.status() == 404 { Response::error(404, "Not found") }
    else { response }
}
```

Root middleware applies to all routes. Inside a group, register middleware before the routes or nested groups that should inherit it. Leaving a group restores the previous prefix and policy. Entry checks run outside in, in registration order. The first `Some(response)` skips the handler. Response functions run in reverse order for entered layers only, including the layer that stopped dispatch.

Use `on_error(map)` when only failures need a response hook. It receives `(&State, &Request, &Response)` if the status **at its turn during unwind** is `400`–`599`. Return `None` to keep the fault, or `Some(response)` to replace it with another error. A `2xx` or `3xx` replacement leaves the original failure intact; this hook cannot make a failed SQL write look successful. `after` and `middleware` can change status, but cannot turn a failed mutable handler into a success or redirect. Such a replacement yields a generic error with the prior error status so the SQL transaction rolls back. Use `on_error` to keep the original details. Register `on_error` **before** a policy if you want to see its denials. Inner hooks run before outer ones, so the outer hook sees the result of any inner conversion. The [typed task example](#binding) keeps API errors as JSON and turns a duplicate form submission into an HTML page without cloning the response.

Automatic OPTIONS, routing failures and malformed bodies bypass this chain, as do transport errors and transaction failures detected after dispatch. Authentication does not grant access to any particular record. Check permissions before reading or changing it.

## Limit, audit and cache a group {#service-layers}

The native listener and the Node host run the same route middleware. In the [gateway example](https://github.com/Hardt-LLC/hum/blob/main/examples/gateway/src/main.rt), public help pages have a small quota and cache; staff routes use the same audit callback with stricter authorization. Run `./hum dev examples/gateway` from the checkout. In another terminal, make four requests in one minute:

```
for n in 1 2 3 4; do
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4317/help/upload
done
```

Starting with a fresh worker, the first three return `200`; the fourth returns `429`. A cached response still costs one request. Here's how to attach the layers to your own routes:

```rt One scope for public help
use hum::{Response, Router};
use hum::middleware::{AuditEvent, RateLimit};

fn audit(event: AuditEvent<'_>) {
    eprintln!("{} {} status={} denied={}", event.method, event.pattern, event.status, event.denied);
}

fn help(path: &str) -> Response {
    match path {
        "/help/upload" => Response::text(200, "Choose one file in the upload form."),
        _ => Response::error(404, "Unknown topic"),
    }
}

fn help_routes(app: &mut Router<()>) {
    app.group("/help", |group| {
        group.audit(audit);
        group.rate_limit(RateLimit::new(3, 60, 128));
        group.cached_read("/:topic", 300, 2, help);
    });
}
```

**Choose who gets charged.** `RateLimit::new(requests, window_seconds, max_users)` gives each verified `req.user()` its own fixed window. Anonymous callers share one separate allowance; a query parameter or identity header cannot buy another. The window boundaries are measured from creation on a monotonic clock. At most `max_users` (1–4,096) distinct verified IDs are tracked per window. A new ID at capacity gets `429`; existing IDs keep their remaining allowance. All buckets reset at the next window. To share one quota between disjoint groups, pass `limit.clone()` to each. Two calls to `new` create separate allowances.

Use `group.require(Policy::User)` before `rate_limit` if anonymous requests should get `401` without spending quota. Add `Policy::Session`, `Policy::AnyRole(&[...])` or `Policy::AllRoles(&[...])` for narrower groups; a signed-in principal missing the requirement gets `403`. Guards, quota and providers run in registration order, including on HEAD. A denial skips later layers and the handler, not the after hooks of already-entered layers.

**Cache public representations only.** `cached_read(pattern, ttl_seconds, capacity, render)` takes a noncapturing function of the decoded path alone. It receives no state, database, request, identity, query, request ID or context. Register only content safe for *every* caller to see: do not read globals, files, external services or other mutable inputs, and do not put credentials or private values in the path. Use `read` for account pages, SQL results, personalized responses or anything that varies by query. No ordinary `read` handler is cached automatically.

The per-route cache uses the decoded path as its key. Only `200` HTML, JSON or text with at most 16 KiB of body and title combined is retained; errors, redirects, conflict alternatives and host actions such as downloads or streams are never stored. Each registration holds 1–256 entries; a fill at capacity evicts the oldest. Hits do not renew the TTL. Concurrent misses can both render. GET and HEAD use the same representation **after** all entry checks; each request still runs its own after hooks. Those hooks' responses are never cached. This buffer is internal to Rattle, not an HTTP cache directive.

**Observe a dispatch, not a commit.** `audit` receives only the method, registered route pattern (such as `/staff/:team`), status after response hooks and `denied` (whether an entry check stopped the handler). It sees denials even if its registration follows the denying guard, and sees cache hits too. A handler's own `403` is not a guard denial. Automatic OPTIONS, routing misses, invalid bodies and requests rejected by the listener or host before dispatch do not trigger it. The event does not certify database commit, snapshot persistence, successful transport or receipt by the client. Use a transactional audit record for durable business events.

Callbacks run synchronously: keep them short, and never use stdout in a hosted worker. The worker may suppress stderr; the example prints there for local development, not durable logging. The limiter and cache do not hold their locks across application callbacks or start background threads. Both are in memory: native workers sharing one router share its budgets, but separate hosted worker processes, replicas and routers with independently constructed limiters do not. A process restart discards its cache and counters. Enforce any fleet-wide quota at a shared boundary.

## Validate once and share the result {#context}

`scope` applies middleware to a set of registrations without adding a path prefix. A policy is just a function that registers layers: call it in any scope or group that needs the same checks. Here two URLs accept `?limit=3`, while a third route needs no query parameter:

```rt Share a validated result limit
use hum::{ContextValue, Request, Response, Router, Tag};

fn bounded_list(routes: &mut Router<Vec<String>>) {
    routes.provide("limit", |_, req| {
        let limit = req.query().u32("limit").filter(|n| *n >= 1 && *n <= 50)
            .ok_or_else(|| Response::error(400, "Expected one limit from 1 to 50"))?;
        Ok(ContextValue::U32(limit))
    });
}

fn recent(items: &Vec<String>, req: &Request) -> Response {
    let limit = req.context().u32("limit").unwrap(); // Supplied by bounded_list.
    Response::html(200, "Recent items", |ui| {
        for item in items.iter().rev().take(limit as usize) { ui.el(Tag::P).text(item); }
    })
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(vec!["First".to_string(), "Second".to_string()]);
    app.scope(|routes| {
        bounded_list(routes);
        routes.read("/recent", recent);
        routes.group("/archives", |archives| archives.read("/recent", recent));
    });
    app.read("/count", |items, _| Response::text(200, &items.len().to_string()));
    app.run()
}
```

`provide` runs in the same order as `guard` and `middleware`. An `Ok` value becomes visible through `req.context()` to subsequent entry checks, the handler (including `typed!` with `request`) and entered after hooks. An `Err(response)` skips later layers and the handler; earlier after hooks still run. If a later guard denies the request, its after hook also sees the values supplied so far. The next dispatch always starts empty, even on the same connection.

Use `ContextValue::Text`, `U32` or `Bool` and read with `text`, `u32` or `boolean`. A missing key or a different type returns `None`; `get` borrows the enum if you need to distinguish the two. A request holds up to 16 distinct values; keys are application string constants of 1–64 bytes, and text values are limited to 1,024 UTF-8 bytes each. An invalid key fails at registration. Publishing a duplicate key, a seventeenth value or oversized text stops dispatch with `500`: these are policy errors. Validate user input in the provider and return a client-safe `400` or `422` yourself.

`provide_route(key, derive)` also passes the **registered pattern** to `derive(&state, &request, pattern)`, including group prefixes and parameter names, not capture values or query strings. Use `req.method()` to distinguish operations; HEAD selects a GET route but reports HEAD. Return `Ok(Some(value))` to publish a value, `Ok(None)` to continue without one or `Err(response)` to deny entry. At the root this covers earlier and later routes, including nested groups. [Triage](triage.html#access) uses this to require ownership unless a particular operation explicitly allows more people.

`ContextValue::Row(row)` moves a flat `Json::Object` into the request. Borrow it with `req.context().row(key)` instead of repeating a database query. A row can have up to 16 distinct fields and 1,024 UTF-8 bytes total across field names and scalar values. Strings count without JSON quoting; numbers, booleans and null count their literal bytes. Nested objects, arrays, duplicate names and values outside these bounds stop dispatch with `500`.

Context does not change `req.user()`, roles, session status or body. For example, a value named `user` is only application data, not a principal. Always use the authentication and permission methods for access decisions.

## Run the process {#process}

An HTTP router can also [read and write SQL](sql.html), [send live updates](streams.html) and [trace requests](operations.html). Configure [browser origins and request limits](security.html) on the host. For a website and API without the host, see the [native task board](native.html#board).

The Node host handles HTTP, authentication, database connections and timeouts. Rattle handles routing, validation and application state. By default one worker handles complete requests in sequence. A [snapshot router](state.html#readers) supports parallel reads. A [PostgreSQL router](postgres.html#pool) also supports parallel writes. Up to 32 requests can be in flight, including bodies still arriving. More get `503`. The host never replays a request. Established durable routers [re-probe failed dependencies](operations.html#recovery); volatile state requires an explicit restart.

`./hum watch` keeps the last working app after a failed build. A successful rebuild restarts the router. `run_stored()` reopens its database. `run()` starts fresh. Keep initialization repeatable: watch probes the candidate before publishing it. Reserve stdout for Hum’s protocol.

Use `./hum release app hum-board:local` in the starter and follow the [private deployment guide](deployment.html#release). An HTTP router cannot run on GitHub Pages. For a self-contained tab with no server, use an [interactive app](first-app.html) and [browser export](browser.html) instead.
