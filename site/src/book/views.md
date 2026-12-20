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
