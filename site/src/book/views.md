# Views and elements

A component borrows a view, writes HTML, and can bind messages as it goes. Use a function for a single control or a named type for a reusable part.

## Write a component {#component}

Take a mutable reference to `View<Msg>` and borrow the data you need. Call this function for each task inside a list:

```rt A keyed list item
fn item(ui: &mut View<Msg>, task: &Task) {
    ui.el(Tag::Li).key(&task.id.to_string()).with(|ui| {
        ui.text(&task.title);
        ui.button(Msg::Remove(task.id)).text("Delete");
    });
}
```

`ui.text` writes an escaped text node. `ui.button` opens a button, sets its type, and records a click binding. No callback needs to outlive the render.

## Reuse a control {#reuse}

A component doesn’t have to know about your model or message enum. Accept a value of type `M: Copy` and let the caller choose the message:

```rt A button shared across apps
fn action<M: Copy>(ui: &mut View<M>, label: &str, message: M) {
    ui.button(message).class("primary").text(label);
}
```

A counter can call `action(ui, "Add one", Msg::Add)`. A checklist can pass `Msg::Save(id)` to a control that edits a specific task. The [checklist source](https://github.com/Hardt-LLC/hum/blob/main/examples/desk/src/screen.rt) uses one generic `title_form` for both adding and editing, with an optional cancel message.

## Compose parts and layouts {#parts}

A struct can borrow its input for just one render. Implement `Component<M>` to render it inside another view. A part that does not bind messages can work with any `M: Copy`, including a server-rendered `Page`:

```rt A shared label
struct Label<'a>(&'a str);

impl<M: Copy> Component<M> for Label<'_> {
    fn render(&self, ui: &mut View<M>) {
        ui.el(Tag::Strong).text(self.0);
    }
}
```

A `Layout` wraps a server-rendered page. It receives the same title as the document and a `FnOnce` that can write the body at most once. The closure can borrow handler data without a static lifetime:

```rt A page shell
struct Site;

impl Layout for Site {
    fn render<C: FnOnce(&mut Page)>(&self, ui: &mut Page, title: &str, content: C) {
        ui.el(Tag::H1).text(title);
        ui.el(Tag::Main).with(content);
    }
}

fn home() -> Response {
    Response::page(200, "Dispatch", &Site, |ui| {
        ui.component(&Label("Shift handoff"));
    })
}
```

Import `Component`, `Layout`, `Page`, `Response`, `Tag` and `View` from `hum`. Text is escaped at the point of rendering. For one-off markup, `Response::html` still accepts a closure directly. See [Dispatch](dispatch-app.html#layout) for a layout that changes navigation when a session is present.

Use `outer.nest(inner)` when a section needs its own heading, navigation or form around the page content. Both layouts receive the document title and render into the same page. Render order is outer → inner → content; each layout decides where to call its `FnOnce`. No intermediate HTML strings, escaping exceptions or `'static` bounds are needed. For example, use the `Site` and `Label` above with a section that borrows its heading:

```rt A shell around a borrowed section
struct Panel<'a>(&'a str);

impl Layout for Panel<'_> {
    fn render<C: FnOnce(&mut Page)>(&self, ui: &mut Page, _: &str, content: C) {
        ui.el(Tag::Section).with(|ui| {
            ui.el(Tag::H2).text(self.0);
            content(ui);
        });
    }
}

fn section(heading: &str, message: &str) -> Response {
    Response::page(200, "Dispatch", &Site.nest(Panel(heading)), |ui| {
        ui.component(&Label(message));
    })
}
```

## Finish each element {#linear}

`ui.el(tag)` lends the view to an `Element`. The element is a linear Rattle value with no `Drop` implementation. You must consume it before you can use the original view again.

`.text(value)`
: Write escaped text and close the element.
`.with(|ui| { ... })`
: Write children with the borrowed view, then close the element.
`.empty()`
: Finish without children. Always use this for `Tag::Input`, `Tag::Img`, and `Tag::Br`.

The type does not check HTML nesting. Choose a valid parent for each child and use [unique sibling keys](keys.html).

## Add attributes {#attributes}

`Tag` and `Attr` are closed enums in `lib/hum/src/view.rt`. Use `.class()` for CSS and `.label()` for an accessible name. Add a boolean attribute only when it should be present.

```
ui.el(Tag::Input)
    .attr(Attr::Name, "title")
    .attr(Attr::Required, "")
    .label("Task title")
    .empty();
```

Hum escapes attribute values and keys. There is no raw HTML or inline script or style API. `.href()` accepts `https://`, `#`, `./`, `../` and local paths starting with one `/`. Use `ui.image("./assets/logo.svg", "Home").empty()` for a relative image. On an [HTTP page](http.html#responses), `ui.post("/tasks")` builds a native form.

## Render a labeled input {#input-field}

`ui.input_field` writes a visible label followed by its input. Supply a unique ID, the label, an optional error, and a closure that finishes the input. Pass the submitted value back on validation failure; Hum escapes it rather than treating it as markup.

```rt A field that stays editable after validation
ui.input_field("task-title", "Task title", error, |input| {
    input.attr(Attr::Name, "title")
        .attr(Attr::Value, draft)
        .attr(Attr::Required, "").empty();
});
```

With `Some("Enter a task title.")`, the input is marked invalid and `aria-describedby` points to the adjacent `task-title-error` alert. Reserve that ID for the helper. With `None`, neither the error nor its reference is rendered. Never echo passwords or tokens in a rejected draft.

## Visit one region of an HTTP page {#visits}

Start with an ordinary link or a native form. Give the part you want to replace a unique `.region(name)`, and put `.visit(name)` on the link or form. Use nonempty names containing only ASCII letters, digits, `-` and `_`. Each response is still a **complete HTML page** with the same named region; you don't need a fragment endpoint.

```rt One list, two ways to visit it
ui.el(Tag::Section).region("feed").label("Incident feed").with(|ui| {
    ui.el(Tag::A).href("/?state=open").visit("feed").text("Open incidents");
    ui.get("/").visit("feed").with(|ui| {
        ui.el(Tag::Button).attr(Attr::Name, "state").attr(Attr::Value, "done").text("Show resolved");
    });
    // Render the filtered list here, on the server.
});
```

Nothing loads by default. Set `HUM_VISITS=1` when starting the hosted HTTP app to serve Hum’s external visits module under the page’s CSP nonce. Without JavaScript, on the native server, or without that setting, links navigate and forms submit as usual. `ui.link` is for a live document’s hash route, not an HTTP visit.

For mutations, use `ui.post(action).visit(name)` and redirect to a bookmarkable GET after success. A validation response can return the complete HTML page with a 4xx status, a matching region, the rejected values and `aria-invalid` fields. The module updates the region, moves focus to the first invalid field or the updated region, announces the result and updates the document title. A POST-only URL is never added to history. Back and Forward read the server again rather than saving form values or stale HTML in history; crossing unrelated region histories can require a full-page GET.

Keep unsaved controls **outside** regions updated by unrelated actions. The task board puts its composer outside the filtered list: the input and button use `Attr::Form` to reference the form by ID, so changing filters keeps the draft but submits to the current filter’s action. Adding a task updates a larger region containing both the composer and the list.

While a submission is pending, marked POST buttons are disabled. The last requested filter runs after a successful update. A validation error or an uncertain outcome stays visible instead. Pages loaded directly through POST keep native navigation until the next GET. If another tab switches accounts, the next visit reloads the complete page. The host rejects an enhanced submission from the old identity before running the handler. This check does not replace authentication or route permissions.

Only mark same-origin links and URL-encoded GET/POST forms intended for partial visits. Downloads, fragments, modified link clicks, other windows, multipart forms, account routes and credential fields stay native. Don’t mark sign-in, sign-out, payment, secret-bearing or file operations. A GET that cannot supply the region falls back to ordinary navigation. If a POST result cannot be confirmed, the module offers a GET to check the current page; it does not automatically send the form again. Scripts in fetched regions do not run.

## Refresh a region from a server event {#live-regions}

In a Hum checkout, start a private task board with the visits module enabled:

```
keys=$(mktemp -d)/accounts
./hum key reviewer "$keys"
HUM_KEYS="$keys" HUM_VISITS=1 ./hum dev examples/server
```

Open the board, sign in with the printed key, then open the **signed-in address** in a second tab. Select **Open** there and type a draft without submitting it. Add a task in the first tab, then mark it complete. The second tab shows the new row and then removes it; its draft, focus and filter do not change. The task board shares one list among all admitted users. This example's notification channel is reserved for signed-in sessions; its messages contain only `changed`, never task titles, identities or HTML.

Use `.live_region("tasks", "/board/events")` **instead of** `.region("tasks")` on the list container. The stream is a same-origin, root-relative GET handled by `Response::events` on a server-selected channel. Each connection (including a reconnect) and each message invalidate the region. Hum reads the **current** bookmark, checks its identity and replaces only the matching region with the server’s HTML. It never executes or renders event data. Connections to the same endpoint are shared; leaving the page closes them. There is no replay log, polling loop or claim that every write was delivered. A disconnected reader can always navigate normally.

Keep drafts outside the live region. Focus inside a control or an edited field in the region defers its automatic replacement; a user-requested visit can still replace it. Background reads don't push history, change the title, steal focus, or navigate on failure. An explicit visit wins a race with a pending refresh, and a failed submission stays visible.

To publish without changing a native form’s redirect, give a visited POST form a **separate** checked write endpoint and a bookmark to read after success:

```rt A form with a publishing counterpart
ui.post("/tasks/1").visit("tasks").publish_via("/board/tasks/1", "/").with(|ui| {
    ui.el(Tag::Button).attr(Attr::Name, "done").attr(Attr::Value, "true").text("Complete");
});
```

The enhanced form submits **once**, to `/board/tasks/1`. That handler enforces the session policy, validates the task ID and fields, updates the board and returns `Response::publish` on the **same channel** as the authorized reader. On `204` the module fetches `/` as a GET; validation HTML can instead render the rejected values. If confirmation is lost it never retries either write route. Without the module the form posts to `/tasks/1` and follows its normal redirect. Guests, native listeners and the existing `/api/tasks` JSON endpoints keep their original behavior; those writes do **not** broadcast. The hosted `/board/tasks` and `/board/tasks/:id` routes also accept checked JSON from a signed-in session. See [streams and authorization](streams.html#routes) before choosing a channel for private data.
