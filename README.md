# Hum

[Overview](https://hardt-llc.github.io/hum/) · [Quickstart](https://hardt-llc.github.io/hum/docs/) · [Your first app](https://hardt-llc.github.io/hum/docs/first-app.html) · [API reference](https://hardt-llc.github.io/hum/docs/session.html)

**Hum for Rattle** is a small, independent experiment in writing interactive web apps in [Rattle](https://github.com/anthropics/rattle). The app runs on the server. You write the model, messages, `update`, and `view` in `.rt` files. A single browser script handles events and DOM updates for every app.

Consider a delete button:

```rust
ui.button(Msg::Remove(task.id)).text("Delete");
```

What happens if the list changes between rendering the button and receiving the click? The browser sends a revision, a slot number, and the event kind. The server looks up the message in the table it built while rendering that revision. If the slot now belongs to a different row, the old click can't delete it.

> **Status:** Experimental. [Rattle's authors advise against production use](https://github.com/anthropics/rattle#security-considerations) because of known issues in Rattle and AnTT. Hum's release mode doesn't fix those issues. Use one instance on a private network with trusted users, code, and build caches. Don't expose it to the public internet. Review the risks separately before handling sensitive data.

## Overview and docs

The overview and developer guide are a [Hum app](site/src/main.rt). [GitHub Pages](https://hardt-llc.github.io/hum/) serves a static export, rebuilt by [GitHub Actions](https://github.com/Hardt-LLC/hum/actions/workflows/pages.yml) on each push to `main`.

To run the live app at [127.0.0.1:4321](http://127.0.0.1:4321/), use `./hum dev site` (or `npm run docs`) with the prerequisites below. Use `./hum dev site 4322` to change the port. To restart without recompiling, run `./hum serve site`.

Try the **Update** tab or press `/` in the guide and search for `reset_on_submit`. The browser sends a Hum event, and Rattle updates the model and renders the next frame. The [guide component](site/src/docs.rt) reads [Markdown chapters](site/src/book/) embedded at compile time. [The counter listing](site/src/counter.txt) links to the actual example source. Rebuild after editing either one.

`npm run docs:build` runs the same native app in export mode. Publish only the contents of `.hum/site/` on a static host with directory indexes enabled. Relative links work under a path prefix. Static pages have no sessions: a browser script switches pre-rendered panels and filters the embedded search index, without contacting a Hum server. The site includes a downloadable `hum.tar.gz` with the framework, examples, tests and site sources. Review the file list in [the exporter](site/build.mjs) before publishing. Never publish the development server.

For a private instance with live events, `./hum release site hum-site:local` packages the site worker, routes, assets and source archive. Set `HUM_IMAGE=hum-site:local` and follow [Run on a private network](#run-on-a-private-network). For a public site, use the static export instead.

## Try it

You'll need Bash, `tar`, Node.js 22 or later, and Docker with `linux/amd64` and AVX2 support. Allow at least 8 GiB of memory for Docker. The first build downloads the pinned toolchain image and Bazel dependencies.

```sh
git clone https://github.com/Hardt-LLC/hum.git
cd hum
```

```sh
./hum dev                         # Release checklist at http://127.0.0.1:4317
./hum dev examples/counter 4318   # A smaller example on a second port
```

In the checklist, edit a task and click **Reverse order** before saving. The draft moves with the task. Watch the state inspector: the server knows which task you're editing, but it hasn't seen the new title yet.

`./hum dev` builds and serves the app. To run those steps separately:

```sh
./hum build examples/desk
./hum serve examples/desk
```

Rebuild after editing `.rt` files, then reload the page. For CSS changes, just reload. Binaries live in `.hum/bin/`. Bazel uses the `hum-bazel-3237c14` Docker volume unless you set `HUM_BAZEL_CACHE`.

The development server listens on loopback without authentication. Don't put it behind a public proxy. To talk to a worker over stdin and stdout without HTTP, run `./hum worker examples/counter`.

### Tests

```sh
./hum test                        # Build both examples and the site, then run Rattle and host tests
npm ci                            # Only the browser and release tests need Playwright
HUM_BROWSER=chrome npm run test:browser
HUM_BROWSER=chrome npm run test:site
```

If you don't have Chrome, run `npx playwright install chromium` and omit `HUM_BROWSER=chrome`.

## Write an app

Copy [the counter](examples/counter/src/main.rt) with `cp -R examples/counter myapp`. In `myapp/BUILD.bazel`, change the `rattle_binary` name to `myapp` to match the directory. Run `./hum dev myapp`. Hum serves `app.css` from the same directory if present.

For an existing package, add `deps = ["//lib/hum", "@rattle//library/std"]` to the binary target. Import `hum::{App, Data, View, run}`, implement `App` for your model, and call `run(model)`.

- **Messages** implement `Copy`. Use small values or stable IDs. Keep strings and collections in the model.
- **`update`** receives the message and any submitted fields. Validate the fields and check permissions here. A valid binding says nothing about whether the user may perform the action.
- **`view`** borrows the model and writes HTML and bindings in one pass. Keep I/O and state changes out of it. A component is an ordinary function that takes `&mut View<Msg>`.

Here's a row from a checklist, stripped down to its key, title, and one action:

```rust
fn item(ui: &mut View<Msg>, task: &Task) {
    ui.el(Tag::Li).key(&task.id.to_string()).with(|ui| {
        ui.text(&task.title);
        ui.button(Msg::Remove(task.id)).text("Delete");
    });
}
```

The full example separates the [model and updates](examples/desk/src/main.rt) from the [view](examples/desk/src/screen.rt).

`ui.el(tag)` returns a [linear `Element`](lib/hum/src/view.rt). It borrows the view and has no `Drop` implementation. You have to finish it with `.with(...)`, `.text(...)`, or `.empty()`. Use `.empty()` for `Tag::Input`, `Tag::Img`, and `Tag::Br`.

`Tag` and `Attr` are closed enums. Hum escapes text, keys, and attribute values. There is no raw HTML, inline script, or inline style API. `.href()` accepts `https://`, `#`, `./`, and `../` prefixes. `ui.image("./assets/mark.svg", "Hum").empty()` accepts only the two relative prefixes. Serve local assets from an explicit file list, as the [site host](site/build.mjs) does. You're responsible for valid nesting and unique keys among siblings.

A key identifies a DOM node across renders. Use the item's ID rather than its position if rows can move. For `Details`, `Attr::Open` sets the initial state. After that, the browser remembers the user's choice. Change the key to start over.

### Events and forms

| Binding | What `update` receives |
| --- | --- |
| `ui.button(msg)` or `.on(Event::Click, msg)` | The bound message |
| `.on(Event::Input, msg)` or `.on(Event::Change, msg)` | The message and `data.get("value")`; checkboxes and radio buttons also report `data.get("checked")` |
| `ui.form(msg)` | The message and named string fields. `data.get(name)` returns the first value. `data.fields()` preserves order and repeated names. |

File uploads aren't supported. With `.reset_on_submit()`, Hum resets only fields that haven't changed since submission. **An accepted event can still fail your app's validation.** Leave off automatic reset if you need to keep invalid input for correction.

The browser sends one HTTP request at a time and coalesces consecutive queued `input` events for the same control. Each response contains a full HTML fragment. The browser matches keys and tags and patches the existing DOM. Listen for `hum:render` on `#hum-root` to inspect `{revision, kind, slot}` in the event's `detail`.

To use a different transport, create a [session](lib/hum/src/lib.rt) with `Session::new(model)`. Read `html()` and `revision()`, then call `dispatch(revision, slot, event, &data)`. If it returns `false`, send back the current frame without replaying the action.

## What Rattle checks

Rattle targets x86-64 Linux. Its [toolchain](https://github.com/anthropics/rattle/blob/main/rattle/README.md) doesn't emit browser Wasm. Hum uses [plain Rattle](https://github.com/anthropics/rattle/blob/main/rattle/docs/GUIDE.md) for linear types and contracts, and the same compiler's `#![dialect(Rust)]` for UI and I/O. There's no translation to Rust, procedural macro, or browser FFI step.

The [event resolver](lib/hum/src/dispatch.rt) is a `#[total]` function. Its two postconditions and the [AnTT specification](lib/hum/specs/Lib.antt) describe both directions of the lookup: it returns the bound message and the next revision **if and only if** the revision matches, there's room to increment it, the slot exists, and the event kind matches. The last `u32` revision never wraps back to zero. On a rejected lookup, the HTTP host returns `409` with the current view. The browser displays it without retrying the event.

The `hum` script pins an [unofficial toolchain image](https://github.com/martinshane/rattle-toolchain) by digest, based on [upstream revision 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56). The default `checked=take` trusts prechecked upstream logic and standard library results. The build checks this project's contracts and proofs locally.

To recheck the upstream dependencies too, use a local Rattle build on x86-64 Linux. Set `RATTLE_HOME` to the upstream `rattle/` directory containing `build/rattle` and `MODULE.bazel`:

```sh
bazel build --override_module=rattle="$RATTLE_HOME" --config=recheck //examples/desk
node host/server.mjs --css examples/desk/app.css -- bazel-bin/examples/desk/desk
```

[Rattle's trust assumptions](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) still apply. The dispatch proof doesn't establish application correctness, HTML safety, or the correctness of the [Node host](host/server.mjs) or [browser runtime](web/hum.js).

## Run on a private network

Each open document owns a native worker and an in-memory model. Tabs don't share a model. Reloading the page or restarting the service creates a new one. There's no persistence or session migration between instances.

### Build the image

Use a trusted build machine. The toolchain can read the entire workspace, so keep secrets **outside** it. The deployment host needs x86-64-v3 Linux, Docker Engine 25 or later, and Compose v2.

```sh
./hum release examples/desk hum-desk:local
npm ci
HUM_BROWSER=chrome npm run test:release
```

The release command runs the library tests and requires the app's `.verdict` before packaging it. The image contains the native app, Node host, browser script, and CSS. It needs neither the compiler nor a Docker socket at runtime. The host and app share a container and UID. They aren't sandboxed from each other.

The release test uses the checklist image, a separate Compose project, and temporary accounts. For your own app, run `./hum release myapp hum-myapp:v1` and `export HUM_IMAGE=hum-myapp:v1`. Builds stay local. To deploy elsewhere, use a trusted registry and pin the image by digest.

### Set up the proxy

The [Compose example](deploy/compose.yaml) publishes only [Caddy](deploy/Caddyfile), on `127.0.0.1:8443` by default. Caddy issues a certificate from its local CA and authenticates each user with HTTP Basic authentication over TLS.

Run this once in Bash. Keep the path in `HUM_SECRETS_DIR` for future deployments. Use a unique, stable ID for each user.

```bash
umask 077
export HUM_SECRETS_DIR="$(mktemp -d "$HOME/.hum-secrets.XXXXXXXX")"
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "$HUM_SECRETS_DIR/proxy"
# Compose preserves file permissions. Keep the directory at 0700 and let UID 1000 read the mounted file.
chmod 0444 "$HUM_SECRETS_DIR/proxy"
caddy=caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
read -rsp 'Password for alice: ' password; printf '\n'
if [[ -n $password ]]; then
  hash=$(printf '%s' "$password" | docker run --rm -i --network none "$caddy" caddy hash-password --algorithm bcrypt) &&
    printf 'alice %s\n' "$hash" > "$HUM_SECRETS_DIR/users"
fi
unset password hash
```

The `users` file has one `ID bcrypt_hash` pair per line. Sharing an account also shares session ownership and quotas. Caddy mounts both files; the app mounts only `proxy`. Use `--force-recreate` on the proxy after changing accounts, and on both services after rotating the shared secret.

### Start and check the service

```sh
docker compose -f deploy/compose.yaml up -d --wait
docker compose -f deploy/compose.yaml cp proxy:/data/caddy/pki/authorities/local/root.crt "$HUM_SECRETS_DIR/root.crt"
curl --cacert "$HUM_SECRETS_DIR/root.crt" --user alice https://localhost:8443/
docker compose -f deploy/compose.yaml logs --tail 30 app
```

To serve other machines, set `HUM_BIND_IP` to a private interface, `HUM_HOSTNAME` to a lowercase internal DNS name, and `HUM_HTTPS_PORT` to the external HTTPS port before starting Compose. Restrict access at the firewall. Distribute only the public CA certificate through your organization's trust process. Keep TLS verification enabled. Protect the `caddy_data` volume: it holds the CA private key.

### Bring your own authentication

You can replace Caddy with an SSO proxy. Keep `app:4317` on a private network accessible only to that proxy. Set `HUM_ORIGIN` to one HTTPS origin with no path or trailing slash. Authenticate every public route, preserve the external `Host` and browser `Origin`, strip `Authorization`, and **overwrite** both of these headers:

- `X-Hum-Proxy`: the 64 lowercase hex digits in `/run/secrets/hum_proxy`. Keep this value out of request and error logs.
- `X-Hum-User`: a stable, case-sensitive ID of 1 to 128 ASCII letters, digits, or `_.@+-` characters.

Every `POST` needs an `Origin`. Hum rejects conflicting origins, duplicate authentication headers, and cross-site requests. It doesn't infer identity or origin from forwarding headers. The browser sends a document token in `X-Hum-Session`. A different user can't use that token to edit or close the document. Your app still owns authorization for individual resources and any durable storage.

### Limits and shutdown

| Variable | Default | Behavior at the limit |
| --- | ---: | --- |
| `HUM_MAX_SESSIONS` | 32 | New documents get `503`. Existing sessions stay open. |
| `HUM_MAX_PER_USER` | 6 | Additional documents for that user get `429`. |
| `HUM_REQUESTS_PER_MINUTE` | 240 | Page opens and events share a 60-second window starting at the user's first request. Excess requests get `429` with `Retry-After`. |
| `HUM_IDLE_TIMEOUT_MS` | 900000 | The idle worker exits. Further events get `410`. |
| `HUM_FRAME_TIMEOUT_MS` | 30000 | The host stops the unresponsive worker and returns `504`. |

The browser asks the host to close a document on navigation. If the document enters the back/forward cache or the request never arrives, the worker can live until the idle timeout.

Events are limited to 64 KiB and 64 fields. Worker frames are limited to 2 MiB. The host tracks up to 4,096 user rate windows. Compose gives the app a read-only root filesystem and caps it at 2 CPUs, 768 MiB of memory, and 256 PIDs. Measure your own workload before changing these limits.

- **Startup.** Before listening, the release host starts a worker, reads the first view, and checks that invalid input leaves it unchanged. `GET /healthz` and `GET /readyz` are loopback-only probes inside the container. Neither opens a session. Readiness doesn't imply spare capacity. Don't publish the probes.
- **Logs.** Watch `status`, `ms`, and `sessions` in the host's JSON logs. For `429` or `503`, check request rates and capacity. For `502` or `504`, check worker failures and latency. Logs omit user IDs, query strings, headers, and form values. Worker stdout is reserved for the protocol. Only the development host forwards worker stderr. Don't automatically retry actions with unknown outcomes.
- **Shutdown.** `docker compose -f deploy/compose.yaml stop` sends `SIGTERM`. The host stops accepting connections, waits up to 15 seconds for in-flight requests, then closes remaining connections and workers. Compose allows 25 seconds. Warn users that replacing the instance interrupts service and resets their pages.
- **Upgrades and rollback.** Keep the previous image digest, settings, and secrets. Set `HUM_IMAGE` to the new digest, run `docker compose -f deploy/compose.yaml up -d --wait`, then sign in and make an edit. To roll back, restore the previous values and run the same command. Don't use `down --volumes` on a deployment you intend to keep: it deletes the CA.

## Design notes

[Elm](https://guide.elm-lang.org/architecture/) and [Yew](https://yew.rs/docs/advanced-topics/struct-components/lifecycle) informed the update loop and typed messages. Rather than keep callbacks alive across renders, Hum rebuilds the binding table alongside the HTML, reusing both buffers.

The distinction between a key and a slot matters. A key follows a row across renders, as in [Leptos](https://book.leptos.dev/view/04_iteration.html). A slot is valid for one revision. The browser protects local edits while a response is in flight, much as [Phoenix LiveView](https://hexdocs.pm/phoenix_live_view/syncing-changes.html) does, but Hum uses sequential HTTP requests rather than a WebSocket or server push.

## License

Hum is released under the [MIT License](LICENSE). It is independent of Anthropic. The site bundles [Geist](site/assets/geist-license.txt) and [Newsreader](site/assets/newsreader-license.txt) under the SIL Open Font License 1.1 and [Phosphor icons](site/assets/phosphor-license.txt) under the MIT License.
