# Your first app

Turn the counter into a scorekeeper. Change the value of a click without touching the browser script.

## Create a package {#package}

From the root of the [Hum source](index.html#run), copy the example into a new directory:

```
cp -R examples/counter myapp
```

The CLI expects the directory and the binary to have the same name. In `myapp/BUILD.bazel`, change `name = "counter"` to `name = "myapp"`. Keep the two dependencies:

```
load("@rattle//bazel:rules.bzl", "rattle_binary")

rattle_binary(
    name = "myapp",
    deps = ["//lib/hum", "@rattle//library/std"],
)
```

## Read the counter {#source}

Open `myapp/src/main.rt`. This is the whole application. Start at `main`: the call to `run` gives Hum a new model with an initial count of zero.

```include examples/counter/src/main.rt
```

Hum uses Rattle’s Rust dialect for UI and I/O. Despite the familiar syntax, this file goes to the Rattle compiler, not Cargo. The resulting x86-64 Linux binary runs on the server.

## Score two points {#score}

Change the `Msg::Add` arm in `update` and the matching button in `view`:

```
Msg::Add => self.0.saturating_add(2),
```

```
ui.button(Msg::Add).text("Add two");
```

Run the new package on a separate port:

```
./hum dev myapp 4319
```

Visit `http://127.0.0.1:4319`. Click **Add two** twice, then **Reset**. The score should go from 0 to 2 to 4 and back to 0.

## Make another edit {#edits}

After changing a `.rt` file, stop the server with Ctrl+C, run the same command again, and reload. For a change to `myapp/app.css`, just reload. A reload always starts a fresh model.
