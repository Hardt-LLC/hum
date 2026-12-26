# Run in the browser

Publish an interactive Hum app as a directory of static files. The browser runs the same Linux executable as the server, inside a WebAssembly emulator.

## Try the checklist {#playground}

[Open the release checklist](https://hardt-llc.github.io/hum/try/desk/). There’s nothing to install. Each tab gets its own Rattle process and starts with a fresh list.

1. Click **Edit** on the first task and type a new title. Don’t save yet.
2. Click **Reverse order**. Your draft follows the row to the bottom.
3. Compare the draft with **Recent messages**. The model has handled `Edit` and `Reverse`, but it hasn’t received the text. Click **Save** to send it.

After the first render, switch your browser’s network panel to **Offline** and add another task. Follow its number, then use Back. Both the edit and the [route change](routing.html) run in the tab. Reloading needs the static files again and starts a new model.

## Export your app {#export}

In the [starter project](first-app.html#package), run:

```
./hum export
```

The CLI builds `app`, checks for its Rattle verdict and writes `.hum/export/app/`. In the full framework checkout, use `./hum export examples/counter` instead. That writes `.hum/export/examples-counter/`.

Upload just the output directory to a static host. Keep all files together, including the licenses. Use HTTPS or loopback HTTP, not `file:` URLs. Serve `.js` and `.mjs` as JavaScript. With Python 3 installed, you can preview the starter locally:

```
python3 -m http.server 8080 --bind 127.0.0.1 --directory .hum/export/app
```

Open `http://127.0.0.1:8080/`. Click **Add one** and **Reset**. In the Network panel you’ll see `app.elf` and `emu.wasm` load once, with no `POST /_hum` on a click.

## What runs where {#execution}

Rattle emits an x86-64 Linux executable, not WebAssembly. The export copies that executable to `app.elf`. A dedicated Web Worker runs it with [elf-in-browser](https://github.com/Hardt-LLC/hum/blob/main/web/elf-license.txt), an independent x86 emulator built as WebAssembly. Hum bundles `web/emu.wasm` and verifies it against [the recorded SHA-256](https://github.com/Hardt-LLC/hum/blob/main/web/emulator.json) before publishing. You don’t need an emulator download, even on the first export. Building the Rattle executable can still require network access.

The browser sends the revision, slot, event kind and fields to the worker instead of an HTTP host. The same Rattle session resolves each message, runs `update` and renders the next frame. Both modes use the same DOM patcher and preserve keyed edits.

## When to use it {#limits}

Use browser export for small, self-contained examples and local tools. It packages a single app and its optional `app.css`. It supports fragment links, not HTTP routes. It does not bundle arbitrary assets, persist data or provide a server-side trust boundary.

> Everything shipped to the browser is public. Never embed credentials, private data or authoritative access checks. The emulator, Web Worker and DOM patcher are not covered by the [dispatch proof](dispatch.html#scope).

The worker has two minutes to load the executable and emulator. It reserves 320 MiB of guest memory, including Rattle’s heap. Each frame must finish within 100 million emulated instructions and 30 seconds, emit at most 2 MiB and return to blocking input. Some devices have insufficient memory. Unsupported system calls or instructions stop the worker. Reload to start a fresh session.

For server rendering, [run the counter locally](first-app.html#package) instead. Keep it on loopback.
