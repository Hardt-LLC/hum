# Native HTTP listener

Run the counter directly over TCP. The compiled Rattle process accepts the connection, dispatches a Hum route, and writes the response. No Node process sits between curl and the application.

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

## Use an existing router {#router}

Register routes once. In the example, the entry point chooses the transport after registration:

```rt examples/native/src/main.rt
if std::env::args().nth(1).as_deref() == Some("--hum-native") {
    app.run_native()
} else {
    app.run()
}
```

`Router::run_native(self)` consumes the router and returns `std::io::Result<()>`. Only the native branch opens a socket; running the example without the flag uses the normal worker protocol. The listener calls `Router::handle` with the validated method, target, media type and UTF-8 body. Route parameters, guard decisions and middleware still belong to the router. `req.user()` is absent and `req.has_session()` is false. Socket operations are unconfined effects; the program uses the TCP implementation from [pinned Rattle](https://github.com/anthropics/rattle/blob/3237c1496/rattle/library/third_party/rust/std/src/net/tcp.rt), not a new verified HTTP stack.

## Know the boundary {#boundary}

The listener binds `0.0.0.0:4317` **inside** the container so Docker can forward a port. The CLI publishes that port only on `127.0.0.1`. Never launch the native binary directly on a shared host, publish on all interfaces, or attach untrusted peers to its Docker network. A loopback Host header is not authentication: any local program or reachable container can supply it. Use trusted applications, build caches and clients. This prototype is not a public-facing server.

The listener accepts a local path and optional query, one `Host` (`127.0.0.1`, `localhost` or `[::1]`, optionally with a decimal port), and at most one `Origin`, which must exactly equal `http://` plus that Host. Cross-site and same-site-but-different-origin Fetch Metadata requests are denied. Command-line requests may omit Origin. There is no CORS mode, proxy identity, access key, cookie session, or TLS.

## Reuse a connection {#connections}

HTTP/1.1 connections are persistent by default. Send another request after reading the previous response, or pipeline requests on the same socket. Responses arrive in request order. `HEAD` reports the same representation length as `GET` but sends no body. `204` and `304` have no body; `205` has zero length. Do not wait for EOF to find the end of an ordinary response: read its `Content-Length` bytes.

The server sends `Connection: close` for a client’s `close` option, a framing error, or the 128th response. It does not dispatch any further bytes on that socket. Open a fresh connection for the next request. Do not automatically replay a mutation if a connection disappears before you read its response: the handler may already have run.

Up to 64 accepted sockets share one router. Each has its own input buffer, response cursor and deadline. The event loop reads or writes a bounded chunk per turn; a slow reader or an incomplete request does not hold up other active sockets. When no socket can progress, Linux `select` waits for readiness or the nearest deadline. The Rattle interface requires socket descriptors below 1024. When all 64 slots are occupied, new connections wait in the operating system’s bounded accept queue. **Handlers still run one at a time.** Keep them short: a blocking or CPU-intensive handler delays every client. The shared counter is process-local, not a durable or replicated store.

## Request and response limits {#limits}

The request head is limited to 8,192 bytes including its terminator, 32 headers, and a 4,096-byte target. Requests use CRLF and ASCII headers with alphanumeric or hyphenated names. An absent `Content-Length` means zero bytes. A nonempty body needs exactly one decimal `Content-Length`, at most 65,536 bytes, and a supported media type: UTF-8 JSON, plain text, or URL-encoded form data. GET, HEAD and OPTIONS do not accept nonempty bodies. Chunked framing, compression, upgrade, trailers and `Expect: 100-continue` are unsupported. Invalid framing is rejected rather than reinterpreted as another request.

An idle socket closes silently after five seconds. Once reading a request starts, the whole head and body share a five-second budget; sending another byte does not renew it. A partial request that expires receives `408` and closes. Each response gets a separate two-second write budget. A disconnect or missed write deadline discards that client’s pending output, not the router’s state.

Native responses support JSON, text, rendered HTML, redirects and empty replies. HTML pages load without host scripts or styles. An application body larger than 2 MiB or a title larger than 4,096 bytes is replaced with an error. Database adapters, static files, uploads, downloads, SSE, WebSockets, host diagnostics and production deployment features require the [hosted server](http.html); the native listener does not provide them.
