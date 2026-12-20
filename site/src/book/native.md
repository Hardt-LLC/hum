# Native HTTP listener

Run a website and JSON API directly over TCP. The compiled Rattle process accepts a connection, dispatches a Hum route, and writes the response. No Node process sits between the browser and the application. Choose the counter for a minimal example or the [task board](#board) for forms, a stylesheet and an API reference.

## Start the counter {#start}

Use a full Hum checkout, Bash, tar, and Docker Engine 28 or newer with a working `linux/amd64` environment, AVX2 support and at least 8 GiB of memory available for the build. Older engines can expose a [loopback-published port](https://docs.docker.com/engine/network/port-publishing/) to other machines on the local network. The first build needs network access to the pinned toolchain image and Bazel dependencies. The container must be allowed to create TCP sockets. The native listener does not run in the browser emulator or inside the usual network-disabled worker container.

```
./hum build examples/native
./hum native examples/native 4317
```

Open `http://127.0.0.1:4317/`. Follow **Read count as JSON**, or in another terminal:

```
base=http://127.0.0.1:4317
curl "$base/api/count"
curl -X POST "$base/api/count"
curl "$base/api/count"
```

On a fresh process the response bodies are `0`, `1`, and `1`: JSON numbers, not strings or objects. All clients share the same in-memory counter. Stop the listener with Ctrl-C; restarting resets it. To use a different host port, change the last argument to `./hum native` and use that port in the URL.

## Run the task board {#board}

Use a different port so the counter can keep running. Build once, then launch four workers sharing one board:

```
./hum build examples/server
HUM_NATIVE_WORKERS=4 ./hum native examples/server 4318
```

In a generated `--server` starter, use `app` instead of `examples/server`. Open `http://127.0.0.1:4318/`. The native server delivers the HTML form and its `/app.css` stylesheet. Follow **API reference** for `/docs`, or fetch `/openapi.json` for the machine-readable operations. By default restarting restores the two example tasks. Opt into a [persistent snapshot](#store) to retain changes. The [hosted task board](http.html#start) uses SQLite and does not share data with the native process.

On a fresh board, add a task with the form, then complete it with JSON. Create a second task through the API and complete it through the form endpoint:

```
base=http://127.0.0.1:4318
curl -i --data-urlencode 'title=Check the links' "$base/tasks"
curl -i -X PATCH --json '{"done":true}' "$base/api/tasks/3"
curl -i --json '{"title":"Check the stylesheet"}' "$base/api/tasks"
curl -i -d 'done=true' "$base/tasks/4"
curl "$base/api/tasks?state=done"
```

The form submissions return `303 See Other` with `Location: /`; the API update returns `200` and creation returns `201`. Reload the page to see both tasks crossed out. An empty title is a `422` validation error and does not add a task. `curl -I "$base/app.css"` reports the stylesheet’s type and byte length without sending the bytes; a normal GET returns the compiled CSS.

## Keep a native snapshot {#store}

After building `examples/server`, create a private, empty directory on a local filesystem. Pass the same absolute path on every start. Do not point it at a project, an upload directory or a hosted SQLite database.

```
mkdir -m 700 "$HOME/hum-board"
HUM_NATIVE_STORE="$HOME/hum-board" HUM_NATIVE_WORKERS=4 ./hum native examples/server 4318
```

Add a task, stop the listener and repeat the second command. The task remains. The launcher mounts the resolved directory at `/state` under the caller’s user and group IDs. On rootless Docker it uses container ID zero, which maps to the daemon’s unprivileged host account. The rest of the container stays read-only. The Rattle program itself checks the snapshot, holds the exclusive lock and replaces `snapshot.json` before acknowledging a successful change. No Node process or SQL driver is involved.

Use a local filesystem with file locking, atomic rename and file and directory sync. Stop the server before copying or restoring the directory. Never edit the live file, remove a lock or share it across machines. A second owner or an invalid snapshot prevents startup rather than discarding the data. A missing HTTP response does not establish whether a change reached disk. This mode adds storage, **not** authentication or TLS.

## Use an existing router {#router}

Register the routes once. Import `hum::Native` and select the transport at the end of `main`:

```rt
match Native::from_args()? {
    Some(native) => native.stylesheet(include_str!("app.css")).serve_stored(app),
    None => app.run_stored(),
}
```

No arguments selects the hosted branch. For a router without `Snapshot`, use `native.serve(app)` and `app.run()` instead. `--hum-native` selects one native worker; `--hum-native N` accepts a single digit from 1 through 8. Setting `HUM_NATIVE_STORE` adds `--store` after the count; only `serve_stored` accepts persistence. Without that flag the same application keeps state in memory. `Native::new(n)?` selects a worker count directly if your application handles its own arguments.

The stylesheet is optional: `native.serve(app)` serves HTML without a style link. Rattle resolves `include_str!` inside the crate root directory. The server starter links `src/app.css` to `../app.css` so both modes use one file. For an existing hosted app, run `ln -s ../app.css src/app.css` from its package directory, then rebuild. Edit the original `app.css` and rebuild to change the compiled style. `stylesheet` registers `GET /app.css`; leave that route free. It uses the router’s normal path validation, `HEAD`, `OPTIONS` and global middleware. The socket writer borrows the static bytes rather than cloning the file for each request. No request path is resolved against a directory. Pages may load a same-origin stylesheet, not inline styles or scripts.

The native entry point consumes the router and returns `std::io::Result<()>`. Routes, guards and middleware use the same dispatch as `Router::handle`. `req.user()` is absent and `req.has_session()` is false. Socket operations are unconfined effects; the program uses the TCP implementation from [pinned Rattle](https://github.com/anthropics/rattle/blob/3237c1496/rattle/library/third_party/rust/std/src/net/tcp.rt), not a new verified HTTP stack.

## Use multiple workers {#workers}

By default one socket loop serves every client. For state that is neither `Send` nor `Sync`, use `app.run_native()` directly. The configurable `Native::serve` entry point requires `S: Send + Sync`. To opt into multiple workers, start the example with:

```
HUM_NATIVE_WORKERS=4 ./hum native examples/native 4317
```

`Router::run_native_workers(self, workers: usize)` requires `S: Send + Sync`. It accepts 1 through 8; 1 uses the single-threaded loop. Other counts return `InvalidInput` before binding. With two or more workers, Rattle threads accept on one nonblocking listener and share one state. Different connections can run `read` handlers in parallel. Handlers registered with `get`, `post`, `put`, `patch` or `delete` get exclusive access, even if a `get` handler is reached by `HEAD`. Guards and after hooks run under the same lock as their handler. The lock is released before writing the response to the socket.

An idle connection does not hold the state lock. A long handler still delays other connections on its worker; a long write also blocks all other handlers that need the state. Workers cannot interrupt a hung handler. A thread creation or fatal listener error asks all workers to stop, waits for them to finish, and returns an error rather than silently serving with a smaller pool. In pinned Rattle a panic aborts the process, not just one worker. In-memory state is lost on exit.

## Know the boundary {#boundary}

The listener binds `0.0.0.0:4317` **inside** the container so Docker can forward a port. The CLI publishes that port only on `127.0.0.1`. Never launch the native binary directly on a shared host, publish on all interfaces, or attach untrusted peers to its Docker network. A loopback Host header is not authentication: any local program or reachable container can supply it. Use trusted applications, build caches and clients. This prototype is not a public-facing server.

The listener accepts a local path and optional query, one `Host` (`127.0.0.1`, `localhost` or `[::1]`, optionally with a decimal port), and at most one `Origin`, which must exactly equal `http://` plus that Host. Cross-site and same-site-but-different-origin Fetch Metadata requests are denied. Command-line requests may omit Origin. There is no CORS mode, proxy identity, access key, cookie session, or TLS.

## Reuse a connection {#connections}

HTTP/1.1 connections are persistent by default. Send another request after reading the previous response, or pipeline requests on the same socket. Responses arrive in request order. `HEAD` reports the same representation length as `GET` but sends no body. `204` and `304` have no body; `205` has zero length. Do not wait for EOF to find the end of an ordinary response: read its `Content-Length` bytes.

The server sends `Connection: close` for a client’s `close` option, a framing error, or the 128th response. It does not dispatch any further bytes on that socket. Open a fresh connection for the next request. Do not automatically replay a mutation if a connection disappears before you read its response: the handler may already have run.

Up to 64 accepted sockets share one router. These slots are divided among the workers; adding threads does not increase the total. A connection stays with the worker that accepted it. Each socket has its own input buffer, response cursor and deadline. Each loop reads or writes a bounded chunk per socket per turn. When no socket can progress, Linux `select` waits for readiness or the nearest deadline. The Rattle interface requires socket descriptors below 1024. When all slots are occupied, new connections wait in the operating system’s bounded accept queue.

## Request and response limits {#limits}

The request head is limited to 8,192 bytes including its terminator, 32 headers, and a 4,096-byte target. Requests use CRLF and ASCII headers with alphanumeric or hyphenated names. An absent `Content-Length` means zero bytes. A nonempty body needs exactly one decimal `Content-Length`, at most 65,536 bytes, and a supported media type: UTF-8 JSON, plain text, or URL-encoded form data. GET, HEAD and OPTIONS do not accept nonempty bodies. Chunked framing, compression, upgrade, trailers and `Expect: 100-continue` are unsupported. Invalid framing is rejected rather than reinterpreted as another request.

An idle socket closes silently after five seconds. Once reading a request starts, the whole head and body share a five-second budget; sending another byte does not renew it. A partial request that expires receives `408` and closes. Each response gets a separate two-second write budget. A disconnect or missed write deadline discards that client’s pending output, not the router’s state.

Native responses support JSON, text, rendered HTML, redirects, empty replies and one optional compiled stylesheet. A stylesheet larger than 2 MiB is rejected before the listener binds. An application body larger than 2 MiB or a title larger than 4,096 bytes is replaced with an error. Database adapters, static directories, uploads, downloads, SSE, WebSockets, host diagnostics and production deployment features require the [hosted server](http.html); the native listener does not provide them.
