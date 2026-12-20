# Send live updates

Subscribe once to receive the next message without polling. A Rattle route chooses the channel; a separate write route decides what may be published. WebSocket clients can send and receive text. Server-sent event (SSE) clients receive the same updates over an ordinary HTTP response.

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

An upgrade must pass normal host, origin, quota and route checks before the protocol switches. An ordinary GET of a WebSocket route receives `426 Upgrade Required`. Once connected, binary messages are refused, and a rejected write closes the sender without notifying the channel. Send only one message at a time; submitting another before the previous write finishes closes the connection. The host checks the connection's credentials before writes, before deliveries and on a 15-second heartbeat. A revoked browser session cannot continue reading or writing new messages. Reconnect through the usual authenticated route.

There are at most 32 subscribers per server, counting both transports and all channels. Channel messages are limited to 16 KiB of UTF-8 before SSE framing; applications may enforce smaller limits. For SSE, each line is transmitted as data, and line endings are normalized to LF by the event-stream format. The host disconnects slow clients instead of queuing unlimited output. Server shutdown or worker loss closes the subscriptions. There is no replay, delivery receipt, or cross-process distribution: after a reconnect, fetch current state from an ordinary read route before relying on new updates.
