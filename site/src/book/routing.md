# Links and routes

Give a screen its own URL without opening a new session. The same links work on a local server and on a static host with no rewrite rules.

## Open a task {#demo}

These are screen locations after a `#`. For a URL that curl or another service can request, register an [HTTP route](http.html#routes) instead.

[Open task 2](https://hardt-llc.github.io/hum/try/desk/#/tasks/2). Edit its title and save. Select **All**, then use the browser’s Back button. The title is still there. In the state inspector, look for `Msg::Navigate` after `Msg::Save(2)`.

The URL identifies a screen, not a copy of your data. A new tab or a reload starts with the original checklist. A task you created in another session might not exist.

## Bind navigation once {#bind}

Add a `Navigate` variant to your message enum. Put one binding on an element that you render on every page, including the not-found page. Use `ui.link` with a local path, without the `#`:

```rt In view
ui.el(Tag::Main).on(Event::Navigate, Msg::Navigate).with(|ui| {
    ui.link("/").text("All tasks");
    ui.link("/?state=open").text("Open tasks");
    ui.link("/tasks/2").text("Task 2");
});
```

The last link renders as `<a href="#/tasks/2">Task 2</a>`. The browser handles copying, opening a new tab and moving through history. Use `.attr(Attr::AriaCurrent, "page")` on the current link. Use `.href("#notes")` for a normal section anchor.

## Match a path {#match}

In `update`, call `data.route()` on `Msg::Navigate`. For a detail screen, match the whole path and read one unsigned integer. Query fields never override path captures.

```rt Read a task ID
fn task_id(data: &Data) -> Option<u32> {
    let route = data.route()?;
    let params = route.at("/tasks/:id")?;
    params.u32("id")
}
```

`/tasks/2?id=9` yields `Some(2)`. `/tasks/02`, `/tasks/2/edit` and `/tasks/no` yield `None`. Each `:name` captures one nonempty segment. Names must be unique. Literal segments are case-sensitive. There are no wildcard matches or implicit redirects.

## Read a query {#query}

`Route::parse` also accepts a path directly, which is useful in tests. Call `route.path()` for the decoded path and `route.query()` for ordered [fields](events.html#fields).

```rt A repeated field
let route = Route::parse("/?state=open&state=done").unwrap();
assert_eq!(route.path(), "/");
assert_eq!(route.query().get("state"), Some("open"));
assert_eq!(route.query().single("state"), None);
```

The [checklist model](https://github.com/Hardt-LLC/hum/blob/main/examples/desk/src/main.rt) shows all tasks when `state` is absent, but rejects repeated or unknown values. Try [an ambiguous filter](https://hardt-llc.github.io/hum/try/desk/#/?state=open&state=done), then follow **Show all tasks**. This fallback is an app view, not an HTTP 404.

## What crosses the wire {#wire}

With no fragment, render the default page in your initial model. On a deep link, the browser first loads the document, then sends one `navigate` event with a single `url` field. Moving back to the bare document sends `/`. Only `#/` routes participate. The document’s own query and ordinary anchors are not forwarded as route data.

Navigation uses the same revision, slot and kind checks as clicks. A queued navigation waits for an in-flight edit. Consecutive pending destinations collapse to the latest one. The HTTP host receives the route in an event body; a [browser export](browser.html) sends it only to its local worker.

## Input limits {#limits}

- Pass a path beginning with one `/`. The limit is 4,096 bytes before decoding, excluding `#`, with up to 64 query fields.
- Percent escapes decode once. In the query only, `+` means a space. Encode a literal plus as `%2B`. A bare query name has an empty value.
- Invalid UTF-8, broken escapes, control characters, extra `#` characters, empty path segments, dot segments, backslashes in paths and encoded path separators are rejected. `/` is valid; `/tasks/` is not.

> Treat a URL as input, not authorization. Validate the route, check access before reading a resource and keep secrets out of browser history. Use navigation to select a view, not to perform a destructive action.
