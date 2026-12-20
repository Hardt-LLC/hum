# Your first app

Turn the counter into a scorekeeper. Change the value of a click without touching the browser script.

## Create a package {#package}

Check the [build prerequisites](index.html#prerequisites). [Download the starter](../hum-starter.tar.gz) and unpack it in an empty directory:

```
mkdir score && tar -xzf hum-starter.tar.gz -C score && cd score
```

If you already have the full Hum checkout, run these commands **instead** from its root:

```
./hum new ../score
cd ../score
```

Both paths give you the same independent project. `app/` contains the counter, `lib/hum/` contains the framework and `./hum` runs the tools. No package installation is necessary. The generator refuses to replace an existing destination.

## Read the counter {#source}

Open `app/src/main.rt`. This is the whole application. Start at `main`: the call to `run` gives Hum a new model with an initial count of zero.

```include app/src/main.rt
```

Hum uses Rattle’s Rust dialect for UI and I/O. Despite the familiar syntax, this file goes to the Rattle compiler, not Cargo. The same x86-64 Linux binary can run on a server or [in a browser](browser.html).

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
./hum watch app 4319
```

Visit `http://127.0.0.1:4319`. Click **Add two** twice, then **Reset**. The score should go from 0 to 2 to 4 and back to 0.

## Make another edit {#edits}

Change `2` to `3` and update the button label. Save the file. `./hum watch` checks the app again. When the terminal prints **Checked app**, refresh the page and click **Add three**. The score starts at zero and goes to 3.

A failed build leaves the last checked binary in place. Fix the error and save again. Hum never reloads the tab for you: refreshing discards the current model. Use Ctrl+C to stop watching, or `./hum dev` to build and serve just once.

Run `./hum test` to build your app and check the library tests. Run `./hum export` to [publish the scorekeeper as static files](browser.html#export).
