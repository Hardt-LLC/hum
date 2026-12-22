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

Keep unsaved controls **outside** regions targeted by unrelated links and submissions. The task board's input and button use `Attr::Form` to reference the add form by ID. Filters and row actions replace the smaller task list, including the form’s current action, without replacing the composer. Adding a task replaces the larger board: success shows a fresh composer; a validation response shows the server's rejected title and error. Both the composer and the list can still receive **background** updates together.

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

Use `.live_region("board", "/board/events")` **instead of** `.region("board")` on the container. The stream is a same-origin, root-relative GET handled by `Response::events` on a server-selected channel. Each connection (including a reconnect) and each message invalidate the region. Hum reads the **current** bookmark, checks its identity and replaces only the matching region with the server’s HTML. It never executes or renders event data. Connections to the same endpoint are shared; leaving the page closes them. There is no replay log, polling loop or claim that every write was delivered. A disconnected reader can always navigate normally.

## Keep a disclosure open during refreshes {#live-disclosures}

`ui.disclosure(summary, open, live_key, body)` renders a native `<details>` with an escaped `<summary>` and a body written into the same view. Set `open` for the initial state. Pass `None` for ordinary server-controlled details, or a public key to keep a reader's toggle during background updates:

```rt A release review panel inside a live region
ui.disclosure("Review notes", false, Some("release-17-review"), |ui| {
    ui.el(Tag::P).text(note);
});
```

A live refresh preserves only the **open/closed bit** when it differs from the last server default. An untouched panel follows the new default. Content, links, attributes and permissions still come from the new page; collapsed content is sent to the browser, so never use a disclosure to hide unauthorized information. A focused summary stays focused on its matching replacement.

Use a stable, nonsecret key unique within the nearest named region (ASCII letters, digits, `-`, `_`), including the workspace and record when appropriate. Matches require the same public GET bookmark, page identity, stream and enclosing regions. Missing, invalid or duplicate keys, hidden panels and exclusive groups (`details[name]`) do not transfer state. A foreground visit uses the server's new details as rendered; a reload starts fresh. No switch state is written to history, storage or the server. The summary works with a mouse or keyboard even without JavaScript or a stream.

## Keep an edit inside a live region {#live-drafts}

Mark each **non-sensitive** field separately with `.live_draft(key)`. This example edits a specific review’s note. Render the form and its controls inside the same live region on every GET:

```rt Preserve a review note while its surroundings refresh
let action = format!("/reviews/{}", review.id);
let note_key = format!("review-{}-note", review.id);
ui.post(&action).visit("reviews").with(|ui| {
    ui.el(Tag::Textarea).live_draft(&note_key)
        .attr(Attr::Name, "note").label("Review note").text(&review.note);
    ui.el(Tag::Button).text("Save note");
});
```

Use a stable, unique key for **one resource and field** within the live region (ASCII letters, digits, `-`, `_`). Include the tenant or workspace if record IDs are local to it. A new record, editing context or permission boundary needs a new key. Never use a list index, display label, secret or session token. The key identifies the field, **not** the user; Hum also checks the page identity, bookmark, stream, field name/type and POST form destination. Authorization still belongs in the handler.

* A text input, textarea, checkbox or single select can keep its **unsent** edit. For a select, give choices distinct explicit values; a removed or disabled choice cannot be restored. A focused select waits for blur so a native picker is not interrupted. Text composition waits until it finishes.
* The latest server markup supplies hidden CSRF values, labels, options, constraints and untouched defaults. Hum keeps an unchanged focused text editor mounted when its enclosing markup still matches. If that markup changes, Hum uses the new field and restores its edit, focus and selection; a replaced control may lose its native Undo history.
* Only use this on ordinary same-origin POST forms. Submit natively or target a `.visit(...)` region that contains the marked controls and their errors, so success can replace the submitted draft. **Never mark private fields**: the library cannot infer that a field called `note` is really a recovery phrase. Passwords, files, hidden controls, identity/payment fields, credential autocomplete and account routes are not draft targets. A missing, ambiguous or incompatible match gets the server's control, not another record’s draft.
* An **unmarked** focused control or unmarked edit still defers the background swap. Explicit visits win over live reads; they do **not** merge drafts. Return rejected public values and field errors on validation and a fresh form after success. Background updates leave a rejected region alone until a foreground visit replaces it; visiting a smaller list inside it does not erase the error. An uncertain submission stays visible and is never retried automatically.

Nothing is saved to history, storage or the server by this helper. A reload or navigation can discard the draft. With JavaScript off, the field is still an ordinary native control.

To publish without changing a native form’s redirect, give a visited POST form a **separate** checked write endpoint and a bookmark to read after success:

```rt A form with a publishing counterpart
ui.post("/tasks/1").visit("tasks").publish_via("/board/tasks/1", "/").with(|ui| {
    ui.el(Tag::Button).attr(Attr::Name, "done").attr(Attr::Value, "true").text("Complete");
});
```

The enhanced form submits **once**, to `/board/tasks/1`. That handler enforces the session policy, validates the task ID and fields, updates the board and returns `Response::publish` on the **same channel** as the authorized reader. On `204` the module fetches `/` as a GET; validation HTML can instead render the rejected values. If confirmation is lost it never retries either write route. Without the module the form posts to `/tasks/1` and follows its normal redirect. Guests, native listeners and the existing `/api/tasks` JSON endpoints keep their original behavior; those writes do **not** broadcast. The hosted `/board/tasks` and `/board/tasks/:id` routes also accept checked JSON from a signed-in session. See [streams and authorization](streams.html#routes) before choosing a channel for private data.
