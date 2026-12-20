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

Each connection carries one HTTP/1.1 request. The listener accepts a local path and optional query, one `Host` (`127.0.0.1`, `localhost` or `[::1]`, optionally with a decimal port), and at most one `Origin`, which must exactly equal `http://` plus that Host. Cross-site and same-site-but-different-origin Fetch Metadata requests are denied. Command-line requests may omit Origin. There is no CORS mode, proxy identity, access key, cookie session, or TLS.

The request head is limited to 8,192 bytes including its terminator, 32 headers, and a 4,096-byte target. Requests use CRLF and ASCII headers with alphanumeric or hyphenated names. Bodies use a single `Content-Length`, up to 65,536 bytes. Nonempty bodies must be UTF-8 JSON, plain text, or URL-encoded forms. GET, HEAD, and OPTIONS do not accept nonempty bodies. There is no chunked framing, compression, upgrade, keep-alive or pipelining. Reads have a five-second budget; writes have a two-second socket timeout. One slow client or handler can delay others.

Native responses support JSON, text, a rendered HTML document, redirects and empty replies. HTML pages load without host scripts or styles. HEAD omits the body. Responses with an application body larger than 2 MiB are replaced with an error. SQLite, static files, uploads, downloads, SSE, WebSockets, host diagnostics and production deployment features require the [hosted server](http.html); they are not implemented by this listener.
