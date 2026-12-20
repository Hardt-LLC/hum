# Publish an API reference

The task board describes its registered HTTP routes in two formats: an OpenAPI 3.1 document at `/openapi.json` and a page you can read at `/docs` without JavaScript. Both come from the same router, so a route registered inside a group appears under its full path.

## Read the task contract {#read}

Run `./hum dev examples/server` in a Hum checkout. Open `http://127.0.0.1:4317/docs` and find `PATCH /api/tasks/{id}`. The braces stand for one path segment. Send a task ID in the URL and a JSON boolean in the body:

```
curl -i -X PATCH --json '{"done":true}' http://127.0.0.1:4317/api/tasks/1
```

On a fresh board this returns the updated task. A well-formed ID that does not exist returns `404`; the string `"true"` in place of the boolean `true` fails input validation with `422`. To give an API client the machine-readable description, follow **OpenAPI JSON** or save it locally:

```
curl -fsS http://127.0.0.1:4317/openapi.json -o tasks-api.json
```

## Start with the route table {#publish}

In your own app, call `openapi` once on the root router, **after** registering the routes and groups and before calling `run` or `run_stored`. You do not need metadata to publish the route list:

```rt app/src/main.rt
app.openapi("Release tasks", "1.0", vec![]);
```

The title and version describe your API. Hum puts each registered method under its path, converts `:id` to `{id}`, and supplies a required string parameter for each unannotated capture. It does not guess whether a handler returns JSON, HTML, a redirect or an empty response. Until you document a status, readers see an unspecified `default` response.

## Describe what a handler accepts and returns {#operations}

Replace the empty-metadata call with `publish(&mut app)` and put the function below in the same file. It describes an existing task-board handler; it does not install a handler. Use the method and full **Hum pattern** (`:id`, not `{id}`), even when registration happens inside nested groups.

```rt app/src/main.rt
use hum::{ApiMethod, ApiOperation, ApiSchema};

fn publish<S>(app: &mut hum::Router<S>) {
    let task = ApiSchema::object(vec![
        ("id", ApiSchema::U32, true),
        ("title", ApiSchema::String, true),
        ("done", ApiSchema::Boolean, true),
    ]);
    let error = ApiSchema::object(vec![("error", ApiSchema::String, true)]);
    let invalid = ApiSchema::object(vec![
        ("error", ApiSchema::String, true),
        ("field", ApiSchema::String, true),
    ]);
    let update = ApiOperation::new(ApiMethod::Patch, "/api/tasks/:id", "Update task status")
        .path("id", ApiSchema::U32, "Task ID as an unsigned decimal integer")
        .json_body(ApiSchema::object(vec![("done", ApiSchema::Boolean, true)]),
                   "Set done to true to complete the task, or false to reopen it.")
        .json_response(200, task, "Updated task")
        .json_response(400, error.clone(), "Malformed task ID or JSON")
        .json_response(404, error.clone(), "Task not found")
        .json_response(415, error, "Expected application/json")
        .json_response(422, invalid, "Expected an object with one boolean field named done");
    app.openapi("Release tasks", "1.0", vec![update]);
}
```

The third value in an object field tuple means **required**; `false` means optional, not nullable. Object schemas reject extra properties. `ApiSchema::array(item)` describes a list. Use `.query("state", ApiSchema::String, false, "Filter by open or done")` to describe an optional query field, `.form_body(schema, description)` for a required URL-encoded form, and `.response(204, "Task deleted")` when there is no payload to describe. Path parameters are always required.

## Know what the reference covers {#scope}

Publication takes a snapshot at startup. The two documentation routes themselves, implicit `HEAD` and `OPTIONS`, and paths served by the host rather than the router are not in that snapshot. Leave `/docs` and `/openapi.json` available for publication. To keep the reference private, protect those routes with the same access controls as other HTTP reads. A guard on a particular group does not hide its paths from the root catalog; do not put secrets in paths or descriptions.

If you remove or rename an annotated route, startup fails rather than publishing a stale definition. If two methods have the same path shape but use different names for a capture, OpenAPI requires a single path: Hum uses one set of names and maps the method's parameter descriptions by position. The metadata describes the contract for clients; it does not validate requests or change handler behavior. Keep descriptions aligned with the [input binding used by the handler](http.html).
