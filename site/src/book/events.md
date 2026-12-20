# Events and forms

Choose when a value leaves the browser: on each edit, on change, or when the user submits a form.

## Bind a control {#bindings}

`ui.button(msg)`
: Binds `Event::Click`. The message arrives without fields.
`.on(Event::Input, msg)`
: Reports the current value as the user edits it. Consecutive queued input events for the same control collapse to the last one.
`.on(Event::Change, msg)`
: Reports a committed change. For a checkbox or radio button, read `data.get("checked")` as well as `data.get("value")`.
`ui.form(msg)`
: Binds `Event::Submit` and sends the form’s named string fields.

For a checkbox, test `data.get("checked") == Some("true")`. The value `"false"` is a string, not an absent field.

## Submit a title {#submit}

This input has no binding of its own. The title stays in the browser until the form is submitted. Use a submit button here: `ui.button` creates a regular button instead.

```rt A checklist form
ui.form(Msg::Add).with(|ui| {
    ui.el(Tag::Input)
        .attr(Attr::Name, "title")
        .label("New task")
        .empty();
    ui.el(Tag::Button)
        .attr(Attr::Type, "submit")
        .text("Add");
});
```

## Read the fields {#fields}

In `update`, `data.get(name)` returns the first matching value or `None`. To read repeated names, iterate over `data.fields()` in submission order.

```
let title = data.get("title").unwrap_or("").trim();
```

Reject empty titles and enforce your own limits in `update`. Hum accepts at most 64 fields and 64 KiB of JSON per event. File uploads are not supported. In a browser export, validation runs on the user’s device. Recheck any values you send to a server there.

## Keep the next draft {#reset}

Use `ui.form(msg).reset_on_submit()` to reset unchanged fields after an accepted submit. If you type a new draft before the response arrives, the later edit survives.

> Acceptance means the event matched its binding. It does not mean the title passed validation. Omit automatic reset when users need to correct invalid input.
