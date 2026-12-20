# Model and messages

Keep the data in the model. Give each action a small, typed message that says what the user meant to do.

## Choose the state {#state}

The counter only needs a `u32`. The checklist keeps a collection of tasks, the [current page](routing.html), and the ID of the task being edited in its model. These are ordinary Rattle values.

```rt examples/desk/src/main.rt
struct Task {
    id: u32,
    title: String,
    done: bool,
}
```

One open document owns one model. Two tabs can edit different lists, even when both belong to the same user. Persist shared state outside the session if you need it to survive a reload.

## Pass IDs, not rows {#messages}

`App::Message` must implement `Copy`. Use an enum for the actions. Put stable IDs in its variants, and keep owned strings and collections in the model.

```rt A minimal checklist
#[derive(Clone, Copy)]
enum Msg {
    Add,
    Save(u32),
    Remove(u32),
}
```

For a task with ID 12, bind `Msg::Remove(12)`. The ID still names that task after sorting. A position such as “the third row” would name a different task.

## Handle a message {#update}

`update` gets mutable access to the model. Match on the message and read any [submitted fields](events.html#fields) from `Data`. Do not put side effects in `view`.

```
Msg::Remove(id) => self.tasks.retain(|t| t.id != id),
```

A matching binding only tells you what was displayed. Check permissions and validate the submitted values before changing state. If validation fails, store an error in the model so the next view can explain it.
