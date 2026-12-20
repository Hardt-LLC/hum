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
`.on(Event::Navigate, msg)`
: Reports a [local route](routing.html) from a link or the browser’s history. Bind it once on a stable element, not on each link.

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

Use the same `Data` methods for forms, path captures and query fields. Choose whether a repeated name is meaningful or an error.

`data.fields()`
: All name-value pairs in order, including repeats. `data.get(name)` returns just the first match.
`data.single(name)`
: The original string only if the name occurs exactly once. An empty string is still a value.
`data.text(name, max)`
: One value, trimmed and nonempty, with at most `max` Unicode scalar values. A visible character can contain more than one scalar.
`data.u32(name)`
: One decimal integer from 0 to 4294967295. Signs, whitespace and leading zeros other than `0` are invalid.

```rt In update
let Some(title) = data.text("title", 100) else {
    self.title_error = true;
    return;
};
self.title_error = false;
self.tasks.push(title.to_string());
```

Hum accepts at most 64 fields and 64 KiB of JSON per event. File bytes do not travel in live events. Use a [native multipart form](files.html) with an HTTP router instead. In a browser export, validation runs on the user’s device. Recheck values and permissions on any server that receives them.

## Keep the next draft {#reset}

Use `ui.form(msg).reset_on_submit()` to reset unchanged fields after an accepted submit. If you type a new draft before the response arrives, the later edit survives.

An accepted event can still fail validation. Keep the same form and controls in the response and mark the form or an invalid field with `aria-invalid="true"`. Hum skips the reset for the whole form. Associate the error with the field so a screen reader can announce it:

```rt Inside the form
let input = ui.el(Tag::Input).attr(Attr::Name, "title").label("Title");
if self.title_error {
    input.attr(Attr::AriaInvalid, "true")
        .attr(Attr::AriaDescribedBy, "title-error").empty();
    ui.el(Tag::P).attr(Attr::Id, "title-error").attr(Attr::Role, "alert")
        .text("Enter a title of 1 to 100 characters.");
} else {
    input.empty();
}
```

Try submitting spaces in the [checklist](https://hardt-llc.github.io/hum/try/desk/), then correct the title. The input clears only on the second submission.
