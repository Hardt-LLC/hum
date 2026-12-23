# Send live updates

Subscribe once to receive the next message without polling. A Rattle route chooses the channel; a separate write route decides what may be published. WebSocket clients can send and receive text. Server-sent event (SSE) clients receive the same updates over an ordinary HTTP response.

## Run native Relay {#native-relay}

Create a native room from a Hum checkout. The CLI does not need Node, npm, `ws` or `HUM_PAGE_SCRIPT`. It compiles the reviewed `app.js` and stylesheet into the application. Use the [native build prerequisites](native.html#project).

```sh
./hum new --native --relay ../team-wire
cd ../team-wire
./hum dev
```

Open `http://127.0.0.1:4317/` in two tabs. Once both show **Live**, post a note in one. The other receives it without reloading. If a WebSocket upgrade is unavailable, Relay reads `/events` over SSE and posts to `/socket` over HTTP instead. Both transports use the same room and admission checks. Without JavaScript the page is a read-only snapshot. History lives in memory unless you configure a [snapshot directory](native.html#store). For a private room, enable [native browser login](native.html#login) and sign in before opening the room. Admission lets you read and post; messages have no byline.

To watch the same room over SSE, leave this running in a terminal:

```sh
curl -N http://127.0.0.1:4317/events
```

After `: connected`, post from the browser, or run the following in another terminal on the anonymous example. A `204` means the write was accepted; look for the tag and numbered entry in the first terminal. `/history` returns retained entries, not a delivery receipt.

```sh
base=http://127.0.0.1:4317
tag=$(openssl rand -hex 16)
curl -i -H 'Content-Type: text/plain' --data-binary \
  "{\"kind\":\"Note\",\"body\":\"Shift started\",\"tag\":\"$tag\"}" "$base/socket"
curl "$base/history"
```

**Native subscription limits.** A single listener admits 32 subscribers total across workers, channels and both transports. The 33rd gets `503`. Each subscriber can queue at most 64 messages or 128 KiB of framed output, whichever comes first; a slow reader is disconnected instead of blocking publishers. WebSocket upgrades require the exact same origin. Text messages are limited to 16 KiB; Relay further limits the post body to 320 UTF-8 bytes. A rejected WebSocket post closes the sender without broadcasting. The listener rechecks session validity for writes and delivery. Snapshot-backed Relay publishes only after the write commits. There is no replay queue or cross-process fan-out: subscribe first, then merge `/history` by ID, and check history rather than automatically resending after a disconnect.

## Run hosted Relay {#relay}

Relay is a shared team wire for notes, decisions and questions. To create a standalone room, run:

```
./hum new --relay team-wire
cd team-wire
./hum add websocket
HUM_PAGE_SCRIPT="$PWD/app/app.js" ./hum dev
```

Or, from a Hum checkout after running `npm ci --ignore-scripts`:

```
HUM_PAGE_SCRIPT="$PWD/examples/relay/app.js" ./hum dev examples/relay
```

Open `http://127.0.0.1:4317` in two tabs. When both say **Live**, post a decision in one and watch it appear in the other. Pause live updates in the second tab, post again from the first, then reconnect: the second tab catches up without discarding a draft. Without the trusted script, the page still shows a Rattle-rendered snapshot; reload it to read new posts. Only point `HUM_PAGE_SCRIPT` at an operator-reviewed local module, never an upload.

Relay stores the latest 24 updates, each with a server-issued number and at most 320 UTF-8 bytes of message text. Posts do not carry a byline. Anyone admitted to this room can read and post; configure [access keys or browser sessions](state.html#keys) before sharing a private room. The hosted room works without the optional `ws` adapter: the browser switches to SSE for reads and ordinary HTTP for writes when the upgrade fails.

**Recovery on either server.** An unexpected disconnect triggers automatic retries, starting at one second and doubling up to 30 seconds. Going offline keeps the draft in the tab; **Pause live updates** stops retries until you choose **Reconnect**. Access denials require your attention instead of continuing to post. Relay subscribes **before** fetching `/history` and merges the snapshot with messages received during the read. It shows each retained number once, newest first. If you missed more than the room retains, it identifies the skipped numbers; those updates cannot be replayed.

Relay never resubmits a write. A matching live echo confirms a post; for an HTTP post a `204` also confirms acceptance. If the echo stalls after that response, Relay reads history again. If the newest number moves backwards, for example after restarting an in-memory room, the tab reports a history reset. If the connection drops before confirmation, check the recovered feed before deciding to send again. Reconnection leaves an edited draft alone.

To write another client, send a WebSocket text frame containing JSON with exactly three fields: `kind` (`Note`, `Decision` or `Question`), `body` (message text), and `tag` (32 lowercase hexadecimal digits). Generate a fresh random tag for each new send. A successful broadcast contains the same `tag` and an `entry` with `id`, `kind` and `body`. The tag correlates a send with its echo; it does not identify a person. `GET /history` returns retained entries oldest first, without tags.

A browser can repeat an HTTP request after a connection failure. While the original entry is among the latest 24, repeating its tag and content returns `204` without another entry or broadcast. Changing the content under that tag returns `409`. A repeated WebSocket send closes the sender without a second broadcast. Once an entry leaves the room, its tag is forgotten. Snapshots keep new tags across restarts and accept older, untagged entries. Back up before upgrading: older Relay binaries cannot open a snapshot containing tags.

`HUM_PAGE_SCRIPT` opts a hosted HTTP app into one operator-provided JavaScript module. It must be an absolute path to a regular file. The host reads it at startup, serves it at `/app.js` and grants only the script tag it creates a fresh nonce for each HTML response. Bundle dependencies into that file. Account forms and host errors stay script-free. Without this setting the browser cannot run scripts on ordinary HTTP pages.

To include the reviewed module in a [private release image](deployment.html#release), run `HUM_PAGE_SCRIPT="$PWD/app/app.js" ./hum release app hum-relay:local` in the starter. Only `app.js` from that package is accepted at build time. Changing the module requires a new image. Do not put secrets in a browser module.

## Subscribe and publish {#subscribe}

Start a private gateway from a Hum checkout after `npm ci --ignore-scripts`. In a standalone app, install WebSocket support with `./hum add websocket`. The key command prints a new access key once. Keep it private.

```
keys=$(mktemp -d)/accounts
./hum key writer "$keys"
HUM_KEYS="$keys" ./hum dev examples/gateway
```

In a Bash or Zsh terminal, enter the printed key at the `read` prompt and press Return. Subscribe in the background. The initial `: connected` comment means the subscription is open; it is not a message. Without the bearer key this request gets `401` instead.

```
read -rs key
base=http://127.0.0.1:4317
curl -sSN -H "Authorization: Bearer $key" "$base/events" &
feed=$!
```

After the comment appears, submit a message from that terminal. The write returns `204 No Content`; the subscription prints `data: Build finished`. The gateway rejects empty messages and messages larger than 1024 UTF-8 bytes without notifying subscribers. Stop curl when finished.

```
curl -i -H "Authorization: Bearer $key" -H 'Content-Type: text/plain' --data-binary 'Build finished' "$base/socket"
kill "$feed"
unset key
```

A signed-in same-origin browser can subscribe with `new EventSource('/events')`, or use `new WebSocket('ws://' + location.host + '/socket')` on the local HTTP session origin. On an HTTPS origin use `wss:` and the page's own host. Listen for `message` events and read `event.data`. For WebSockets, wait for `open` before sending. A successful send reaches all current subscribers on that channel, including the sender. The host loads the optional `ws` package only for WebSocket upgrades; without it, an otherwise accepted upgrade returns `503`. SSE and normal HTTP publishing do not need it.

## Choose the channel in Rattle {#routes}

A GET handler subscribes; it does not poll or wait inside the worker. Every incoming WebSocket text message runs the POST handler at the **same request target**, with the authenticated principal, session status and `text/plain` input. Return `Response::publish` only after accepting the write. There is no automatic broadcast of client input, and the published text need not match the input.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Request, Response, Router};

fn events(_: &(), _: &Request) -> Response { Response::events("updates") }
fn socket(_: &(), _: &Request) -> Response { Response::websocket("updates") }

fn submit(_: &mut (), req: &Request) -> Response {
    match req.text() {
        Some(text) if !text.is_empty() && text.len() <= 1024 => Response::publish("updates", text),
        _ => Response::error(422, "Expected 1 to 1024 bytes of text"),
    }
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(());
    app.read("/events", events);
    app.read("/socket", socket);
    app.post("/socket", submit);
    app.run()
}
```

Channel names are case-sensitive: use 1–64 ASCII letters, digits, underscores, dots or hyphens. Choose the name on the server. Everyone admitted to the same channel receives its messages. For private audiences, authorize the reader and writer in your routes and choose a channel for that audience; a channel name is not a credential. In a local app that permits guests, these handlers permit guests too. Configure [access keys or browser sessions](state.html#keys) for a private deployment. Never put keys into a WebSocket URL.

## Rejection and disconnects {#lifecycle}

Subscriptions require the app's own origin. An ordinary HTTP write from an [allowed API origin](security.html) can publish after authorization. On stored and SQL routers the host first validates the publication, then commits the write, then notifies current subscribers. A sender disconnect during the write does not cancel delivery to the others.

On the hosted server, an upgrade must pass normal host, origin, quota and route checks before the protocol switches. An ordinary GET of a WebSocket route receives `426 Upgrade Required`. Once connected, binary messages are refused, and a rejected write closes the sender without notifying the channel. Send only one message at a time; submitting another before the previous write finishes closes the connection. The host checks the connection's credentials before writes, before deliveries and on a 15-second heartbeat. A revoked browser session cannot continue reading or writing new messages. Reconnect through the usual authenticated route.

There are at most 32 subscribers per server, counting both transports and all channels. Channel messages are limited to 16 KiB of UTF-8 before framing; applications may enforce smaller limits. For SSE, each line is transmitted as data, and line endings are normalized to LF. Each subscriber has a budget of 64 pending frames or 128 KiB of framed publications, including the publication currently being written. SSE line expansion counts toward the byte limit. A full queue or a stalled write disconnects that reader; other subscribers and publishers do not wait for its socket to drain. These are application limits, separate from the operating system's socket buffers.

Server shutdown or worker loss closes the subscriptions. There is no transport replay, delivery receipt or cross-process distribution. To recover without a race, subscribe first, then fetch current state from an ordinary read route and merge newer messages by their application IDs. Do not replay unconfirmed writes unless your application offers an explicit idempotency contract.
