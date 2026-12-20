# Keys and local state

A key identifies a node across renders. A slot identifies an event binding in just one render.

## Run the checklist {#checklist}

[Try the checklist in your browser](https://hardt-llc.github.io/hum/try/desk/) or run it locally from the full source directory:

```
./hum dev
```

If you’re running locally, open `http://127.0.0.1:4317`. Try this in either version:

1. Click **Edit** on the first task. Type a new title without saving.
2. Click **Reverse order**. The editor moves to the last row, with your draft intact.
3. Check the state inspector. The model has received `Edit` and `Reverse`, but not the new title. Click **Save** to send it.

## Key the row {#identity}

Use a stable task ID, unique among siblings. Put the key on the element that moves, not just on an input inside it.

```
ui.el(Tag::Li).key(&task.id.to_string()).with(|ui| {
    ui.text(&task.title);
});
```

The browser matches keyed siblings by identity and unkeyed siblings by position among other unkeyed nodes. A different tag, or a changed control type or name, can require a new node.

The browser sends one event at a time. Before sending a queued action it reads the current slot from the surviving node. If that node has disappeared, the browser skips the action.

## Reset local state {#reset}

On `Tag::Details`, `Attr::Open` sets the initial state. After that, the browser remembers the reader’s choice. Change the key to replace the node and start over.

Keys do not persist data. Removing a row and rendering it again later creates a fresh node. Save any draft you want to keep before removing the editor.
