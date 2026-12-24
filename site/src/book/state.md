# State and access

Keep a small Rattle model across restarts, run reads in parallel and give each request an authenticated user. The server starter uses SQLite by default. Access keys are optional.

## Restart without losing an edit {#restart}

In the [server starter](http.html#start), run `./hum dev`. Add a task, stop the server with Ctrl+C, then run `./hum serve`. Reload the page. Both the task and its ID survive. Deleting a task never makes its ID available again.

The starter stores the board in `.hum/data/app.sqlite`. In the full checkout, `./hum dev examples/server` uses `.hum/data/examples/server.sqlite`. Set `HUM_DATABASE` to a private path for a different file, or start with `HUM_DATABASE=:memory: ./hum dev` for a disposable board. A relative path starts at the project root. The database is separate from the binary and is never part of a starter download.

> Only one host can own the file. Use a local filesystem with SQLite locks, hard links and durable syncs. Stop the server before copying or replacing the database. Never delete a journal to force a restart.

## Define a snapshot {#snapshot}

Use `run()` for a stateless or in-memory service. For tables, bound queries and migrations, use [run_sql()](sql.html) with its own database file. Use `run_stored()` when one small, shared model must survive a restart. Here is a complete counter for `app/src/main.rt`. Use a new database, not the task board’s file.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Json, Request, Response, Router, Snapshot};

struct Count(u32);

impl Snapshot for Count {
    fn snapshot(&self) -> Json { Json::u32(self.0) }

    fn restore(value: &Json) -> Option<Self> {
        Some(Count(value.as_u32()?))
    }
}

fn show(count: &Count, _: &Request) -> Response {
    Response::json(200, count.snapshot())
}

fn increment(count: &mut Count, req: &Request) -> Response {
    count.0 = count.0.saturating_add(1);
    show(count, req)
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Count(0));
    app.read("/count", show);
    app.post("/count", increment);
    app.run_stored()
}
```

```
HUM_DATABASE=.hum/data/count.sqlite ./hum dev
```

In a second terminal, run `curl -X POST http://127.0.0.1:4317/count`. Restart with the same database path and request `GET /count`. The number is unchanged.

A snapshot is a single compact JSON value, at most 65,536 UTF-8 bytes and 32 containers deep. This is not a table mapper or a query API. Include all state that affects later requests, such as the next unused ID. `restore` must reject invalid values and reproduce the same JSON, including field order and number spelling. The [task example](https://github.com/Hardt-LLC/hum/blob/main/examples/server/src/main.rt) includes a schema version and checks the order of IDs.

New databases start with the value passed to `Router::new`. An existing database takes precedence. An invalid, incompatible or locked database prevents startup instead of resetting the app. Back up the file before changing the format. There is no automatic migration.

## Back up and restore a standalone native snapshot {#native-recovery}

Stop the native listener first. Use the **compiled Linux app** that serves this model with `Native::serve_stored`, not `./hum`. The commands require a [build from alpha.29 or later](native.html#project) but no host, shell, database driver or populated `PATH`. For an existing task board in `$HOME/hum-board`, run the following as one chain so a failed backup cannot restore an older archive:

```sh
mkdir -p -m 700 "$HOME/board-backups" "$HOME/board-recovered" &&
  HUM_NATIVE_STORE="$HOME/hum-board" PATH= ./app snapshot backup "$HOME/board-backups/board.json" &&
  HUM_NATIVE_STORE="$HOME/board-recovered" PATH= ./app snapshot check "$HOME/board-backups/board.json" &&
  HUM_NATIVE_STORE="$HOME/board-recovered" PATH= ./app snapshot restore "$HOME/board-backups/board.json"
```

`backup` requires a committed `snapshot.json`; it never seeds an empty store. `check` reads the backup without creating or changing a snapshot. `restore` writes **only into an empty store**. It never overwrites an existing model, even if that model is corrupt. Leave the old store in place until you have started the app with the recovered directory and checked a known record and its ID. Use your usual key, session and other access settings when you start serving again.

For a retryable **offline** recovery step, use `HUM_NATIVE_STORE="$HOME/board-recovered" ./app snapshot ensure "$HOME/board-backups/board.json"`. It installs into an empty directory or succeeds without replacing the sole `snapshot.json` if its bytes already match the validated backup. An active store, different or newer model, unsafe permissions, extra entry or interrupted staging file fails the command. Investigate a mismatch instead of clearing the destination. Do not put this command in a normal restart loop: any committed edit makes the old backup stale.

Both directories must already exist, be caller-owned `0700` directories on a local filesystem, and have absolute physical paths without symlinks, `.` or `..`. Use a separate backup directory, outside the store and any configured keys, sessions or uploads. Give the archive a new `.json` filename other than `snapshot.json`. A committed source must be a caller-owned, single-link `0600` regular file; backups are created `0600` and can also be read at `0400`. No command follows file symlinks. Even `check` takes the exclusive locks on the store and archive directories. Do not edit, rename or share either directory while it is in use.

The archive contains only the model’s canonical JSON in a versioned envelope. It does **not** contain the account table, sessions, uploads or a SQL database. The app checks SHA-256 for accidental damage, runs its own `Snapshot::restore`, and requires the restored model to serialize to exactly the same value. An app with the same compatible model can accept the archive; this is neither a signature nor encryption. Protect the backup like the model itself. Raw JSON, a SQLite backup from `hum backup`, and archives for incompatible models are not interchangeable.

The Linux recovery commands need `/proc/self/fd`, directory locks, atomic no-replace rename, and file and directory sync. A failed or interrupted publish may leave `.hum-snapshot.pending`; do not rename it into place or delete any lock. `check` validates visible contents only. It cannot tell whether a file will survive a crash after a directory sync failure. If backup durability is uncertain, keep the source and create a new backup under a fresh name on healthy storage. Wait for success before relying on it. If restore durability is uncertain, retain the known-good archive and restore into a new empty directory.

## When a write commits {#commit}

1. The writer runs the handler and the [middleware](http.html#guards). The final response determines the outcome.
2. For a write with a `2xx` or `3xx` response, Hum checks that the new snapshot can be restored and that the reply fits the frame. The host commits any change to SQLite before sending the response.
3. A `4xx` or `5xx` response, a lossy snapshot or an oversized reply restores the previous model. An uncertain commit retires the pool. Check the stored result before retrying; [recovery](operations.html#recovery) does not replay the request.

This covers only the model served by `run_stored()`. The in-process `handle()` method does not open a database or roll back changes. A file write, email or remote request cannot be undone. A disconnected client may miss a successful commit. Check the result before retrying a write.

## Refund an expense exactly once per quote {#refunds}

The [SQLite ledger](sql.html#ledger) starts with 10,000 cents. `POST /entries` spends from that balance. The list keeps the original receipts, even after a refund. To find out how much of one expense is still refundable, read the entry:

```sh
base=http://127.0.0.1:4317
curl -sS -X POST "$base/entries" -H 'Content-Type: application/json' -d '{"memo":"Paper","cents":750}'
curl -sS "$base/entries/1"
# {"id":1,"memo":"Paper","cents":750,"outstanding":750,"remaining":9250}
```

Send the two balances **as you read them**, plus the amount to move back to the budget. For the example above:

```sh
curl -i -X POST "$base/entries/1/refunds" -H 'Content-Type: application/json' \
  -d '{"outstanding":750,"remaining":9250,"cents":250}'
# 200: {"outstanding":500,"remaining":9500}
```

Both full and partial refunds are supported. Zero, negative, non-integer or out-of-range amounts return `422`. A refund larger than the outstanding expense, a transfer above the budget ceiling, a missing expense, or either balance no longer matching the quote returns `409`; neither balance changes. Two clients submitting the same quote cannot both succeed. After a conflict or lost reply, read the entry again before deciding whether another refund is due. Replaying the **original** successful refund cannot move money again, even after a restart: this expense’s outstanding balance only decreases. Creating a new expense is not idempotent; repeating `POST /entries` requests another purchase.

**Arithmetic contract.** `hum::bounded_transfer(source, destination, amount, ceiling)` takes four `u32`s. It returns `Some((source - amount, destination + amount))` exactly when the amount is positive, the source is within the ceiling and covers the amount, and the new destination fits within the same ceiling. Otherwise it returns `None`, without wrapping, saturating or panicking. The AnTT contract states conservation over mathematical integers: the two new balances sum to the same amount as the two old balances, even when that sum itself does not fit in a `u32`. The function does no I/O and makes no claim about where its inputs came from.

**Persistence boundary.** A debit transfers from the budget into a new expense. A refund transfers in the opposite direction. The handler compares the quoted outstanding amount in the expense `UPDATE` and compares the quoted remaining budget in a second `UPDATE`. Both must change exactly one row in the same [transaction](sql.html#transactions); no preliminary read is needed for a refund. This is what connects the arithmetic to real balances, not the proof alone. The 10,000-cent total across the budget and all outstanding expenses assumes the original opening balance, these writers, correct SQL execution and a durable commit. The proof does not verify the database, disk, host, HTTP delivery or authorization. This example is a shared ledger; restrict access before entering real data.

## Hold the last units of stock {#stock}

The same [Ledger example](sql.html#ledger) has a separate ten-unit stock pool. `GET /inventory` returns `capacity`, `available`, `held` and `confirmed`. Choose a positive integer reservation ID that has never been used. With a fresh Ledger running:

```sh
base=http://127.0.0.1:4317
curl -i --json '{"units":10}' "$base/reservations/7"
# 201: {"id":7,"units":10,"state":"held"}
curl -sS "$base/inventory"
# {"capacity":10,"available":0,"held":10,"confirmed":0}
curl -i -X POST "$base/reservations/7/confirm"
# 200: {"id":7,"units":10,"state":"confirmed"}
```

To give the units back instead, use `POST /reservations/7/release` **while the reservation is held**. Confirmation and release take their quantity from the stored reservation, not the request body. Either operation closes the entire hold. `GET /reservations/7` shows the current state. A missing reservation reads or settles as `404`. A duplicate ID, insufficient stock, or settling an already confirmed or released ID returns `409` without changing the stock. A zero or non-`u32` hold size returns `422`.

The [checked transitions](dispatch.html#reservations) calculate replacement balances. A unique insert prevents reusing a reservation ID; a conditional update matches that ID, its units and its held state. The same transaction must also replace the stock counts it observed. Starting with ten, available plus held plus confirmed stays ten across these writes. Retrying a successful hold with the same ID or retrying settlement cannot allocate stock again, even after another reservation takes the same number of units. Keep terminal rows: deleting them would allow old IDs to name new holds.

## Capture against a payment authorization {#payments}

Ledger also has independent payment records. They neither charge the shared expense budget nor confirm stock. Each authorization fixes a ceiling in cents. Choose a new positive integer ID. `GET /payments/:id` returns the current quote, or `404` for a missing record.

```sh
base=http://127.0.0.1:4317
curl -i --json '{"authorized":1000}' "$base/payments/9"
# 201: {"id":9,"authorized":1000,"captured":0,"refunded":0,"uncaptured":1000,"outstanding":0}
curl -i --json '{"authorized":1000,"captured":0,"refunded":0,"cents":750}' "$base/payments/9/captures"
# 200: {"id":9,"authorized":1000,"captured":750,"refunded":0,"uncaptured":250,"outstanding":750}
curl -i --json '{"authorized":1000,"captured":750,"refunded":0,"cents":300}' "$base/payments/9/refunds"
# 200: {"id":9,"authorized":1000,"captured":750,"refunded":300,"uncaptured":250,"outstanding":450}
```

Only 250 cents can still be captured, not 550. A refund changes the outstanding charge, not the original authorization or the lifetime captured total. Send exactly the three quoted counters plus a positive `cents` amount. A malformed field, a zero amount or a value outside `u32` returns `422`; the HTTP endpoint also requires a positive authorization. A duplicate ID, a stale or inconsistent quote, a missing payment on change, an overcapture or an overrefund returns `409`.

The [payment API](dispatch.html#payments) checks the arithmetic. One SQL update matches the ID, fixed authorization and **both** old lifetime totals before replacing them. At least one counter strictly increases on every success, so its quote cannot succeed again even if the net charge returns to its old value. A conflict or lost reply is a reason to read the record, not to blindly retry a fresh quote. These are shared local accounting records: the example does not authenticate payers, contact a payment processor, send money, or guarantee that a client received a committed result.

## Parallel reads {#readers}

Register GET handlers on a stored router with `read`, not `get`. A read receives `&State` instead of `&mut State`. Keep reads, guards and middleware free of side effects, including mutation through shared references. A stored router rejects mutable GET handlers at startup.

```
HUM_READERS=2 ./hum serve
```

By default one worker handles everything. With `HUM_READERS` set to 1 through 8, separate Rattle workers handle GET, HEAD and OPTIONS. Writes still run one at a time. A reader refreshes its copy from committed state on demand. A read that overlaps a write can see the old value. A read started after a successful write sees that change or a later commit.

More readers cost memory and may slow down small requests. They do not make SQLite commits asynchronous. In a framework checkout, run `./hum test` and then `./hum worker bench/routes` to time in-process dispatch separately from HTTP, storage and worker startup.

## Require an access key {#keys}

In a server starter, stop the running server and issue a key outside the project directory. Use a private directory and keep the printed key in a password manager. The file holds user IDs and digests, not the original keys.

```
keys=$(mktemp -d)/accounts
./hum key alice "$keys"
HUM_KEYS="$keys" ./hum dev
```

Open `http://127.0.0.1:4317/`. Hum redirects HTML visitors to `http://hum-4317.localhost:4317/_hum/session`. Enter the key. The board shows **Signed in as alice**. Choose **Sign out** to revoke this session. The form works without JavaScript.

The dedicated hostname keeps the cookie off `127.0.0.1` and `localhost`. Browsers do not isolate cookies by port. Use a browser that resolves subdomains of `localhost` to loopback, and do not run unrelated services on the same hostname. Keep the development server private.

For an API client, use the same key as a Bearer token. In Bash, read it without echoing or putting the value in the curl arguments:

```
read -rsp 'Access key: ' key; printf '\n'
printf 'Authorization: Bearer %s\n' "$key" | curl -i -H @- http://127.0.0.1:4317/api/tasks
unset key
```

An unauthenticated API call gets `401`. With `HUM_KEYS` set, the host checks access before dispatching to any application handler. The stylesheet and local health probes remain available. A missing, empty or malformed key file prevents startup. Add another key with `./hum key`, or remove an account’s lines to revoke its keys, then restart. Do not use passwords in place of generated keys.

Issue a scoped key with `./hum key alice "$keys" --roles editor,publisher`. Use up to 16 distinct, case-sensitive names of 1–48 ASCII letters, digits, underscores or hyphens, without spaces. Only that key and sessions started from it receive those [roles](identity.html#authorize); other keys for Alice keep their own permissions. Keys issued without the option have no roles. Restart the host after changing the file.

## Sessions and permissions {#sessions}

`req.user()` gives the verified ID, not a key or cookie. `req.has_session()` distinguishes a browser session from a Bearer key or a proxy alone. The example shares one board across all authenticated users. Check resource permissions in your own [guards and handlers](http.html#guards).

With keys enabled, `/_hum/session` belongs to the host. On the dedicated browser origin, POST with a Bearer key and an empty body to issue or rotate a session. GET with a cookie returns the current user as JSON unless the client requests HTML. DELETE revokes the cookie. Session changes and writes with a cookie require a matching `Origin`. Do not send a Bearer key and a cookie together on application requests.

Cookies are host-only, `HttpOnly` and `SameSite=Strict`, plus `Secure` behind the HTTPS proxy. Sessions expire after one hour by default, regardless of activity. Set `HUM_SESSION_SECONDS` to 1 through 86,400 to change it. Restarting the host ends local sessions, but does not revoke keys or clear committed data. [Redis sessions](redis.html#sessions) survive a host restart with the same configuration. They do not let two hosts open the same SQLite file.

For a [private deployment](deployment.html#release), the proxy still authenticates every user. An optional key must identify the same account. Caddy consumes HTTP Basic credentials and strips `Authorization`; use the browser form for a second check with this proxy. Signing out of Hum does not sign out of the proxy.
