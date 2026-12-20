# Websites and APIs

Serve a web page and a JSON API from one Rattle program. Add a task in a browser, read it with curl, then change it without opening the page.

## Start a server {#start}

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

The responses are `201 Created`, `204 No Content`, then `404 Not Found`. The example holds up to 100 tasks in memory. Restarting resets the list for everyone.

> The local server has no authentication. Keep it on loopback. Hum and Rattle are experimental. Use only trusted code, users and build caches.

## Write a handler {#handler}

Here’s a complete smaller app. Replace `app/src/main.rt` in a starter and run `./hum dev`. Visit `/` or request `/api/hello/Ada`.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Json, Request, Response, Router, Tag};

fn home(_: &mut (), _: &Request) -> Response {
    Response::html(200, "Hello", |ui| {
        ui.el(Tag::H1).text("Hello");
        ui.el(Tag::A).href("/api/hello/Ada").text("Read as JSON");
    })
}

fn hello(_: &mut (), req: &Request) -> Response {
    let name = req.params().single("name").unwrap();
    Response::json(200, Json::object(vec![
        ("hello", Json::string(name)),
    ]))
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    app.get("/", home);
    app.get("/api/hello/:name", hello);
    app.run()
}
```

`Router::new(())` needs no shared data. The [task server](https://github.com/Hardt-LLC/hum/blob/main/examples/server/src/main.rt) passes a `Board` instead. Each handler takes `&mut Board` and `&Request` and returns one `Response`. The request is borrowed for that call. Store owned values if they need to survive it.

To dispatch a request without a listener, call `app.handle("GET", "/api/hello/Ada", "", "")` before `run`. The last two arguments are the bare media type and body. Inspect `status()`, `body()`, `allow()` and `location()` on the response. For HTML, `body()` is the page fragment before the host adds the document shell.

## Choose a route {#routes}

Register `get`, `post`, `put`, `patch` or `delete` with a literal pattern and a handler. Use `/` for the root. A `:name` captures one nonempty path segment. Names contain ASCII letters, digits or underscores and must be unique within the pattern. Use at most 31 segments. There are no wildcards or automatic trailing-slash redirects.

Hum compares paths for the requested method. A literal wins over a capture at the first differing segment, regardless of registration order. `GET /posts/top` can coexist with `GET /posts/:id`. A second `GET /posts/:name` would be ambiguous and fails at registration.

- `HEAD` runs the GET handler and the host suppresses the body. Keep GET handlers free of mutations.
- `OPTIONS` returns `204` and an `Allow` header for a known path. A different unsupported method gets `405` and the same header. An unknown path gets `404`.
- The host reserves `/app.css`, `/healthz` and `/readyz`. It does not turn arbitrary paths into filenames.

The [Rattle contract](https://github.com/Hardt-LLC/hum/blob/main/lib/hum/src/dispatch.rt) on `prefer` checks one step of selection. A matching path’s candidate replaces the current choice if and only if its method matches and its rank is higher. This does not prove the pattern parser, the rank calculation, authorization or any handler correct.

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
`req.user()`
: The ID authenticated by the [private proxy](deployment.html#release), or `None` in development. A client-supplied identity header does not sign a user in.

A body must be UTF-8, at most 65,536 bytes and uncompressed. GET, HEAD and OPTIONS take no body. For writes use `application/json`, `application/x-www-form-urlencoded` or `text/plain`. A malformed body gets `400`, an oversized one `413`, and an unsupported encoding or nonempty media type outside that list `415`. Check the expected type and validate fields before mutating state. The task API uses `422` for a well-formed document with an invalid title or status.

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

The response must fit in a 2 MiB worker frame, including JSON escaping and metadata. An oversized reply becomes a `500` error. This does not undo changes the handler has already made.

## Guard a handler {#guards}

Register a function with `app.guard(require_user)` before `app.run()`. This example deliberately denies access on the unauthenticated development server.

```rt A guard for the task server
fn require_user(_: &Board, req: &Request) -> Option<Response> {
    if req.user().is_none() {
        return Some(Response::error(403, "Sign in first"));
    }
    None
}
```

Guards borrow state read-only and run in registration order before a selected handler. The first `Some(response)` stops dispatch. Automatic OPTIONS and routing errors don’t invoke handlers or guards. Authentication alone does not grant access to any particular record. Check permissions before reading or changing it.

## Run the process {#process}

The Node host handles HTTP, authentication and timeouts. One Rattle worker owns the routes and shared state. It handles one complete request at a time. Up to 32 requests can be in flight, including bodies still arriving. More get `503`. A slow handler blocks later work. The host does not replay a request or silently replace a failed worker. Check readiness and restart explicitly.

`./hum watch` keeps the last working app after a failed build. Each successful server rebuild starts fresh state. Keep initialization repeatable: watch probes the candidate before publishing it. Reserve stdout for Hum’s protocol.

Use `./hum release app hum-board:local` in the starter and follow the [private deployment guide](deployment.html#release). An HTTP router cannot run on GitHub Pages. For a self-contained tab with no server, use an [interactive app](first-app.html) and [browser export](browser.html) instead.
