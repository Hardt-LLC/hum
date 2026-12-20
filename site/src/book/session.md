# App and Session

Use App to describe a program. Use Session to run one document over a transport of your choice.

## The App trait {#app}

```rt lib/hum/src/lib.rt
pub trait App {
    type Message: Copy;

    fn update(&mut self, message: Self::Message, data: &Data);
    fn view(&self, ui: &mut View<Self::Message>);
}
```

`run(model)` starts the standard input/output loop and returns `std::io::Result<()>`. Keep stdout free for the protocol. The Node host starts one native worker per document. A [browser export](browser.html) runs that same loop in a Web Worker instead.

## Embed a session {#session}

To provide another transport, import `hum::{Session, Event, Data}` and hold a session for each document. Here is one turn with the [counter](first-app.html#source):

```
let mut page = Session::new(Counter(0));
let accepted = page.dispatch(0, 0, Event::Click, &Data::new());
assert!(accepted);
assert_eq!(page.revision(), 1);
```

`Session::new(model)`
: Renders the first view at revision zero.
`html()` and `revision()`
: Return the current HTML fragment as a borrowed string and the revision as a `u32`.
`dispatch(seen, slot, kind, &data)`
: Returns `true` after updating the model and rebuilding the frame. On `false`, nothing changed. Send the current frame without replaying the event.

Use `Data::new()` and `data.push(name, value)` with owned strings to preserve duplicate field names.

## Observe a render {#browser}

In the browser console, listen on the mounted root. The runtime fires `hum:render` after applying a response, including a stale response.

```
document.querySelector('#hum-root').addEventListener('hum:render', event => {
  const { revision, kind, slot } = event.detail;
  console.log(revision, kind, slot);
});
```

The revision describes the displayed frame. The kind and slot describe the event that prompted the request. This is not a signal that application validation succeeded.
