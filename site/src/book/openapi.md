# Publish an API reference

The task board describes its registered HTTP routes in two formats: an OpenAPI 3.1 document at `/openapi.json` and a page you can read at `/docs` without JavaScript. Both come from the same router, so a route registered inside a group appears under its full path.

## Read the task contract {#read}

Run `./hum dev examples/server` in a Hum checkout and open `http://127.0.0.1:4317/docs`. Choose **PATCH** under **Method**, then **Browse**. Follow **PATCH /api/tasks/{id}** to see the contract for that operation. Bookmark the page or copy its address to share it. Opening the reference for a write operation reads the documentation; it does not send a PATCH request.

The braces stand for one path segment. To perform that update yourself, send a task ID in the URL and a JSON boolean in the body:

```
curl -i -X PATCH --json '{"done":true}' http://127.0.0.1:4317/api/tasks/1
```

On a fresh board this returns the updated task. A well-formed ID that does not exist returns `404`; the string `"true"` in place of the boolean `true` fails input validation with `422`. To give an API client the machine-readable description, follow **OpenAPI JSON** or save it locally:

```
curl -fsS http://127.0.0.1:4317/openapi.json -o tasks-api.json
```

The reference lists each field, its type and whether it is required. Expand a response’s **application/json schema** to inspect nested objects, array items and integer bounds. Request schemas start open. A required field marked `nullable` must still be present; an optional field may be omitted.

Use **All operations** to return to the index. On a generated service with related collections, choose a collection under **Path** and browse its methods. Open its GET operation to inspect documented parent-ID query filters and the response's `items` and `next_after` fields. To see which fields an update requires, choose the item path with `{id}` and **PUT** together. The explorer shows only the selected operation's schemas. The form and disclosure controls work without JavaScript; you never enter a credential or a request body.

## Export without running a server {#export}

From a checkout, build the task board and capture its document. In a server starter, omit `examples/server`.

```
./hum routes examples/server
./hum routes examples/server --json | jq '.[] | select(.method == "PATCH")'
./hum openapi examples/server > tasks-api.json
jq -e '.paths["/api/tasks/{id}"].patch.responses["200"]' tasks-api.json
```

Only the JSON document goes to stdout. This runs the compiled application over its worker pipe, using initial state for a stored router. It does not bind a socket, load a saved snapshot, run migrations, execute SQL or schedule jobs. An undocumented router, a live document or a handler that needs SQL fails the export. In CI, require a zero exit code before publishing the file. The result describes the application routes, not host session endpoints or reverse proxy policy.

## Start with the route table {#publish}

In your own app, call `openapi` once on the root router, **after** registering the routes and groups and before calling `run` or `run_stored`. You do not need metadata to publish the route list:

```rt app/src/main.rt
app.openapi("Release tasks", "1.0", vec![]);
```

The title and version describe your API. Hum puts each registered method under its path, converts `:id` to `{id}`, and supplies a required string parameter for each unannotated capture. It does not guess whether a handler returns JSON, HTML, a redirect or an empty response. Until you document a status, readers see an unspecified `default` response.

## Register a route and its contract together {#api-route}

For JSON endpoints, use [typed route declarations](http.html#api-route) instead of registering a route and describing it separately. With On-call's `Open<'a>` input, `Incident` output and `create` handler, you can publish just the opening endpoint like this:

```rt Register a JSON-only endpoint
let open = hum::api_route!(app, post, "/api/incidents", "Open an incident", request, json: Open<'_> => 201, Incident, create)
    .error_response(409, "Conflicting opening or exhausted incident numbers");
app.openapi("On-call", "1", vec![open]);
```

This calls `create(&mut state, req, input)` after validation and serializes `Ok(incident)` at `201`. The same types supply the closed request and response schemas. `query:` produces one parameter per field; `Option<T>` is optional, not nullable. `body:` advertises JSON **and** URL-encoded forms; `json:` and `form:` advertise only their own media type. A `path:` type must have one required scalar field per capture **including group prefixes**, with the exact capture names. Use local patterns inside groups: `"/"` documents the group root. Collect the returned operations and publish them once on the root router.

For a collection, use `api_routes!(router; (declaration), (declaration), ...)`. Its result can go straight to `app.openapi` or be combined with operations from other groups. Each entry accepts the same sources and handlers as `api_route!`. On-call uses this for its queue, detail, opening and transition operations; see [the registration](gin.html#binding).

The operation includes `400` for malformed input and invalid path or query fields. A body adds `413` for size, `415` for media type, and `422` for field validation. These responses use the `ApiError` schema. Add a route-specific JSON error with `errors [404 => "Incident not found", 409 => "Stale revision"]` after the entry's closing parenthesis, or call `op.error_response(404, "Incident not found")` on a single operation. List only new statuses. The declaration describes the payload; the handler still has to produce it, directly or via `From<MyError> for Response`.

A JSON success needs a `2xx` status that permits a body (not `204` or `205`). For a mutation with no representation, use `=> no_content, handler`. `Ok(())` produces an empty `204` and its OpenAPI response has no `content` member. This is distinct from a JSON response containing `null`.

[Private JSON fields](http.html#private-fields) are omitted from response `properties` and `required`, including nested objects, just as they are from the reply. Request schemas are unchanged: a sign-in form can still require `password`. Prefer separate input and output types so private data never enters the response object.

If a handler also returns plain text for a status already documented as JSON, use `open.also_response(422, "text/plain", ApiSchema::String, "Invalid fields or unavailable service")`. This sets the shared description and adds the text schema without dropping the JSON binding error. The other supported additional types are `text/html` and `application/octet-stream`. Register each status and each representation only once.

Use `json:` for nested lists. A query string or URL-encoded form can bind scalars and repeated scalars, not arrays of arrays. Hum rejects incompatible declarations at startup, including `body:` routes that promise both formats.

## Describe what a handler accepts and returns {#operations}

Derive `ApiInput` on a request struct and `ApiObject` on a response struct. The field names and types drive both the schema and the code that reads or writes those fields. For example, the task board uses these declarations for `PATCH /api/tasks/:id`:

```rt app/src/main.rt
use hum::{ApiError, ApiInput, ApiMethod, ApiObject, ApiOperation, ApiValue};

#[derive(ApiInput)]
struct Status { done: bool }

#[derive(ApiObject)]
struct Task { id: u32, title: String, done: bool }

fn publish<S>(app: &mut hum::Router<S>) {
    let error = ApiError::api_schema();
    let update = ApiOperation::new(ApiMethod::Patch, "/api/tasks/:id", "Update task status")
        .path("id", u32::api_schema(), "Unsigned decimal task ID")
        .json_body(Status::api_schema(), "Set done to true to complete the task, or false to reopen it.")
        .json_response(200, Task::api_schema(), "Updated task")
        .json_response(400, error.clone(), "Malformed task ID or JSON")
        .json_response(404, error.clone(), "Task not found")
        .json_response(415, error.clone(), "Expected application/json")
        .json_response(422, error, "Invalid task status");
    app.openapi("Release tasks", "1.0", vec![update]);
}
```

The handler reads `req.bind_json::<Status>()` and returns `Response::json(200, task.to_json())`. Call `publish(&mut app)` after registering the handler. Metadata uses the method and full **Hum pattern** (`:id`, not `{id}`), even inside nested groups. It does not install a handler.

`String`, `&str`
: A JSON string. On input, trim surrounding whitespace and reject empty text or NUL. `#[max_chars(100)]` limits the **trimmed** input to 100 Unicode scalar values.
`bool`, `u32`
: A boolean or unsigned integer up to 4,294,967,295. JSON strings do not coerce.
`Vec<T>`
: A JSON array with the item schema for `T`. A form or query repeats the name for each scalar item. Use JSON to send an explicitly empty list.
`Option<T>`
: By default, omit the property for `None`. A present input must validate as `T`; explicit `null` is not valid. For an **output** property that must always be present, annotate it with `#[api(nullable)]`, e.g. `#[api(nullable)] next_before: Option<u32>`. Hum writes `null` for `None`, and the schema marks the field required and allows either the inner type or null.

Both derives support named structs with no type parameters and at most one borrow lifetime. Object schemas reject extra properties. An `ApiObject` can contain another `ApiObject`; `Vec::<Task>::api_schema()` describes a list of tasks. Schemas expand inline. Recursive types and more than 32 levels of arrays and objects are rejected at schema construction. Represent links to other nodes with IDs instead.

Input fields accept the scalar types above and their list/optional forms. A derived input string schema describes trimming, rejection of empty text and NUL, and any `max_chars` limit. It does not publish the trimmed limit as `maxLength`: surrounding whitespace can make a valid raw string longer. Document additional application rules in the operation text.

Use `.form_body(Status::api_schema(), description)` for the same type bound with `req.bind_form::<Status>()`. Use `.query("state", String::api_schema(), false, description)` for an optional query field and `.response(204, "Task deleted")` when there is no payload. Path parameters are always required.

For custom representations you can still pass an `ApiSchema` directly. `ApiSchema::Integer(-20, 20)` describes an inclusive signed range. `ApiSchema::nullable(ApiSchema::U32)` accepts an unsigned number or JSON `null`; this is independent of whether the field must be present. For example, `ApiSchema::object(vec![("cursor", ApiSchema::String, false)])` describes a closed object with an optional string. `ApiSchema::array(item)` describes a list. With a manual schema, keep the field types and required flags in sync with the handler yourself.

## Know what the reference covers {#scope}

Publication takes a snapshot at startup. The two documentation routes themselves, implicit `HEAD` and `OPTIONS`, and paths served by the host rather than the router are not in that snapshot. Leave `/docs` and `/openapi.json` available for publication. To keep the reference private, protect those routes with the same access controls as other HTTP reads. A guard on a particular group does not hide its paths from the root catalog; do not put secrets in paths or descriptions.

If you remove or rename an annotated route, startup fails rather than publishing a stale definition. If two methods have the same path shape but use different names for a capture, OpenAPI requires a single path: Hum uses one set of names and maps the method's parameter descriptions by position. Publishing metadata does not change handler behavior. Use the same derived type in the operation and in the [handler’s binding](http.html#binding) or encoder to keep them aligned.
