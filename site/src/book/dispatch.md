# Event dispatch

Why can’t a late click on Delete remove the task that just moved into the same position?

## A stale click {#stale}

At revision 7, slot 3 means `Remove(12)`. The list changes. At revision 8, the same slot means `Remove(25)`. Now the server receives a request made against revision 7:

```
{"revision":"7","slot":3,"kind":"click","fields":[]}
```

The resolver rejects the old revision before interpreting the slot. Neither task is deleted. The HTTP host returns `409 Conflict` with the current frame. A browser worker returns a `stale` frame instead. In either case, the browser clears its queue and asks the user to review the page.

## The dispatch contract {#contract}

`resolve` in `lib/hum/src/dispatch.rt` is a `#[total]` Rattle function. It returns the bound message and next revision if and only if all four conditions hold:

1. The submitted revision equals the current one.
2. The revision is less than `4,294,967,295`. It cannot wrap back to zero.
3. The slot exists in the current binding table.
4. The submitted event kind matches the kind in that slot.

The `accepted` postcondition rules out other successes. The `complete` postcondition rules out rejecting a valid lookup. The predicate for the first three checks lives in `lib/hum/specs/Lib.antt`.

## HTTP route selection {#routes}

Hum starts a rank at one in the [HTTP router](http.html#routes), then appends a bit for each segment. A literal adds a one; a capture adds a zero. For example, `/teams/new` has rank seven (binary `111`), while `/teams/:id` has rank six (`110`). Both match `/teams/new`, but the literal wins when both support the requested method.

`extend` returns twice the old rank plus the bit if and only if the bit is zero or one and the old rank is below 2³¹. That keeps the leading bit intact through 31 segments. `prefer` returns a candidate if and only if the method matches and its rank is strictly higher than the previous best. The router looks up `HEAD` as `GET`, but a selected guard and handler still see `HEAD`.

If no handler wins, `method_miss` decides whether to advertise the methods collected for that path. An empty set gives `404` without `Allow`, even for `OPTIONS`. A nonempty set gives `204` for `OPTIONS` and `405` for anything else, both with `Allow`. For example, with a literal `POST /teams/new` and a captured `GET /teams/:id`, `OPTIONS /teams/new` advertises `GET, HEAD, POST, OPTIONS`. These contracts check decisions over the supplied method set and ranks; they do not prove path matching, header formatting or guard behavior.

There is also a stepwise ordering proof. If one valid prefix already outranks another, appending a capture to the leader and a literal to the other cannot reverse their order. That is why a later literal cannot compensate for an earlier capture. The proof covers a single rank extension, not the entire router traversal.

## Stored state changes {#commit}

The stored worker decides whether to serialize a [replacement snapshot](state.html#commit) **after** middleware returns. `snapshot_stage` admits a candidate exactly when the literal method was classified as a write, the original response encoded without being replaced by a size error, its status is 200–399, and its frame is smaller than 2 MiB. The strict limit reserves one byte for the tab, even on a read. A `GET` or `HEAD` can therefore return `200` without serializing or publishing a replacement. A handler that edits state and returns `201` does not publish that edit if middleware changes the final status to `400`.

Before publication, Hum parses the candidate snapshot and checks that restoring it reproduces the same JSON. `commit_size` then accepts if and only if the status is 200–399, the snapshot has 1–65,536 bytes, and the snapshot and reply fit in 2 MiB including the tab. The reply already includes its newline. Exactly 2 MiB fits; one extra byte rejects the write and the worker restores the previous snapshot.

The proofs cover the decisions on the supplied flags and lengths, not the correctness of the encoder, application snapshot, rollback implementation or disk commit. Those boundaries also need integration tests.

## Identity, roles and SQL decisions {#access}

When a protected route checks a policy, `policy_denial` distinguishes an absent principal (`401`) from an authenticated principal missing the required grant (`403`). A satisfied requirement has no denial. This decision does not authenticate the principal itself.

`Database::expect_one` uses `affected_row_error`: exactly one changed row succeeds on a clean handle. A different count is a conflict (`409`); a previously failed handle returns `500` for any count. `transaction_veto` combines the original guard, the current handle and the callback result. A callback cannot turn a failed transaction into a success by replacing its handle and returning `Ok`.

These total functions check decisions at the boundary between an HTTP worker and the host:

- `identity` accepts an anonymous request only if its session flag is false and its role field is empty. A nonempty user ID may take up to 128 bytes and the combined roles up to 783 bytes. The decoder separately validates the characters and individual fields.
- `grants` accepts a particular role exactly when there is a principal, the zero-based slot is below 16, the role occupies 1–48 bytes and its bytes equal the requested role. `req.has_role` checks the roles supplied by the host, not the form or query string.
- `sql_status` preserves a clean response and any explicit error. A failed transaction paired with a status below 400 becomes 500. A handler cannot restore a commit-eligible status by ignoring an error recorded by the SQL handle.
- `statement` reserves one of 128 calls before entering either SQL driver. It rejects writes on read-only handles, SQL over 8,192 bytes and more than 64 bindings. An accepted call advances the count by exactly one without overflow.
- `commit_sql` allows the native driver to request commit exactly when the transaction is active, no operation failed and the checked HTTP status is 200–399. This does not prove that PostgreSQL accepted or persisted a commit.
- `next_revision` requires equal positive revisions below 2,147,483,647. Its result is exactly one higher and still fits a signed SQL integer. The [records package](sql.html#package) also compares the observed revision in the database write, where concurrent edits can actually race.
- `manage` requires a nonempty principal. It accepts the exact owner or a principal with an elevated role grant. An anonymous request cannot manage a record even if the stored owner is empty.
- `publish` accepts only an authorized, unpublished draft whose submitted revision matches the current one. The revision must be positive and leave space for a signed 32-bit increment. A success returns exactly the next revision. [Fieldnotes](fieldnotes.html#conflicts) also tests the revision in the database update so a stale form cannot publish a later edit.

These are predicates over the values passed to them. They do not prove that the host verified a credential, supplied the right roles, or committed the requested database operation. Check [identity policy](identity.html) and [transaction behavior](sql.html#transactions) separately.

## Reserving capacity in a handler {#verified}

`hum::verified::Quota` tracks **used** units, not free units. `Quota::new(used, limit)` returns `None` only if usage already exceeds the inclusive limit. `reserve(amount)` spends available units; `release(amount)` gives used units back. Both return a replacement quota or `None`, without changing the old one. Read either balance with `used()` or `remaining()`.

For example, `Quota::new(2, 5)` has three units available. Reserving all three succeeds; reserving four does not. Releasing two from the original quota succeeds; releasing three does not. A zero limit is valid, but a zero reservation or release never is. All of this works through `u32::MAX`, even if adding the requested amount to usage would wrap. Choose a database column that can hold your application's limit: a PostgreSQL `INTEGER` cannot store the full `u32` range.

Use `with_limit(new_limit)` to change the capacity without losing usage. For a quota with two used seats, `with_limit(2)` leaves no room, `with_limit(5)` leaves three seats, and `with_limit(1)` returns `None`. It uses the same checked opening split. Persist the new limit under the same revision as seat reservations.

## Writing with a checked revision {#revision}

Two requests can both read the last available seat. To prevent both from taking it, pair the quota calculation with a conditional database write. Here the caller has authorized access to `team` and read `used`, `limit` and `observed` from **the same team row**. Only `expected` comes from the submitted revision. Every change to this row's usage or limit must advance its revision.

```rust
use hum::{Database, HttpResult, Json, Response};
use hum::verified::{Quota, Revision, RevisionConflict};

fn reserve_seat(db: &mut Database, team: u32, used: u32, limit: u32,
                observed: u32, expected: u32) -> HttpResult {
    let revision = Revision::advance(observed, expected)?;
    let quota = Quota::new(used, limit)
        .ok_or_else(|| Response::error(500, "Invalid stored seat count"))?;
    let booked = quota.reserve(1)
        .ok_or_else(|| Response::error(409, "No seats left"))?;
    let changed = db.execute(
        "UPDATE teams SET seats_used = ?, revision = ? WHERE id = ? AND revision = ?",
        vec![Json::u32(booked.used()), Json::u32(revision.next()),
             Json::u32(team), Json::u32(revision.observed())],
    )?;
    if changed == 0 { return Err(RevisionConflict.into()); }
    Ok(Response::empty(204))
}
```

With `id` as the primary key, the update can affect at most one row. `Revision::advance` rejects a stale expectation, revision zero, or a value with no signed SQL `INTEGER` successor. Its error converts to a `409 Conflict` response through `?`. A write that loses a race *after* this check changes zero rows; return the same conflict rather than claiming a booking. Database errors still propagate separately.

**Proof boundary.** The total function `quota_remaining` accepts exactly `used ≤ limit` and proves that the two opening balances sum to the limit. Both changes use `bounded_transfer` in opposite directions. Its contract proves the exact debit and credit, conservation of their mathematical sum, and success for every positive, funded move within a quota. `next_revision` proves equality with the expectation and an exact, representable successor. The public types package these results; the proofs do not inspect the handler's SQL, authorize the team, control other writers, or establish that a transaction committed.

## Settling a stock reservation {#reservations}

Use `hum::verified::{Inventory, Reservation, ReservationStatus}` when a hold needs an identity and a terminal state. `Inventory::new(capacity, held, confirmed)` accepts exactly the openings where held plus confirmed does not exceed capacity. The rest is available. All quantities are `u32`; a stock of zero is valid. Read the partition with `capacity()`, `available()`, `held()` and `confirmed()`.

`stock.hold(units)`
: Moves a positive number of available units to held stock. Returns `Some((new_stock, reservation))` with status `Held`, or `None` if the request is zero or unfunded.
`reservation.confirm(stock)`
: Moves all its units from held to confirmed. Confirmed units remain unavailable. Returns replacements for **both** stock and reservation.
`reservation.release(stock)`
: Moves all its units from held to available. Both confirm and release reject a terminal reservation or insufficient held stock. Use a [divisible claim](#orders) for partial settlement. Neither kind expires automatically.

Read the claim with `units()` and `status()`. `Reservation::restore(units, status)` accepts a positive amount and one of `ReservationStatus::Held`, `Confirmed` or `Released`. Restore the matching reservation and stock from your own storage. A positive amount and a status are not evidence that a client owns a hold.

**Proof boundary.** Two checked quota splits establish the opening partition; every accepted transfer debits and credits exactly the same number, leaving the third bucket unchanged. `settle_hold` accepts exactly a live, funded transfer whose destination fits and explicitly rejects a terminal claim. A `Reservation` cannot be copied or cloned, and either settlement method takes ownership. But this does not establish that two inputs came from the same inventory or prevent two workers from restoring the same stored hold. The [Ledger handlers](state.html#stock) tie it to a unique, never-reused ID, compare the stored state and counts, and commit both replacements together. That is what prevents two requests from consuming the same claim.

## Capturing and refunding a payment {#payments}

`hum::verified::Payment::authorize(limit)` opens a fixed authorization with zero captured and refunded. `Payment::new(authorized, captured, refunded)` restores it only if `refunded ≤ captured ≤ authorized`. `captured()` and `refunded()` are **lifetime totals**; neither decreases. `outstanding()` is the net charge, not the amount still available to capture.

```rt
use hum::verified::Payment;

let p = Payment::authorize(100).capture(70).unwrap().refund(20).unwrap();
assert_eq!((p.uncaptured(), p.outstanding(), p.refunded()), (30, 50, 20));
assert!(p.capture(31).is_none());
assert!(p.refund(51).is_none());
```

Capture moves positive units from uncaptured to captured, capped by `authorized()`. Refund moves positive units from outstanding to refunded, capped by `captured()`. Both return `Option<Payment>` with a replacement value; a rejected operation changes nothing. A refund does not replenish capture room. A zero authorization is a valid empty library value. Exact moves work through `u32::MAX` without adding an unchecked amount to a balance.

**Proof boundary.** The `payment_totals` contract and `payment_partition` lemma establish that uncaptured plus outstanding plus refunded equals authorized over mathematical naturals. Both changes use `bounded_transfer`. Its `cumulative` postcondition says that, for two balances partitioning a ceiling, the credited total strictly increases, does not exceed the ceiling, and still sums to that ceiling with its complement. The ceiling is the authorization for capture and the captured total for refund. These contracts cover the arithmetic kernels, not a particular currency, a processor authorization, or a database commit. A replayed call on an old value computes the same replacement. For an at-most-once database change per accepted quote, compare both cumulative totals at write time as in the [Ledger payment example](state.html#payments).

## Ship part of an order and cancel the rest {#orders}

For stock alone, use `Inventory::hold_partial(units)`. It returns replacement inventory and a `PartialReservation`. `claim.fulfill(stock, units)` transfers pending units to confirmed stock; `claim.cancel(stock, units)` makes them available again. Each returns both replacements or `None`. A claim is closed when `pending()` reaches zero; `fulfilled()` and `cancelled()` retain how it closed. To restore it, pass the original unit count and both lifetime counters to `PartialReservation::restore`.

For a fixed-price line, `hum::verified::LineOrder` composes that claim with a payment. Placing the order holds every unit and authorizes the whole line. Fulfilling captures exactly the shipped units' price; cancelling costs nothing. Refunds are credits against the outstanding charge, **not** stock returns. These are local accounting operations, not calls to a payment processor.

```rt
use hum::verified::{Inventory, LineOrder};

let stock = Inventory::new(10, 0, 0).unwrap();
let (stock, order) = LineOrder::place(stock, 5, 57).unwrap(); // 5 units, 57 cents each
let (stock, order) = order.fulfill(stock, 3).unwrap();
let (stock, order) = order.cancel(stock, 2).unwrap();
let order = order.refund(70).unwrap();
assert_eq!((stock.available(), stock.held(), stock.confirmed()), (7, 0, 3));
assert_eq!((order.claim().pending(), order.payment().captured(), order.payment().outstanding()), (0, 171, 101));
```

The line price and unit count must be positive and their product must fit a `u32`. `LineOrder::restore(units, unit_cents, fulfilled, cancelled, refunded)` derives captured cents from shipped units and rejects inconsistent counters. A rejected transition returns no replacements. A successful transition is still only a proposed edit to the state that you read.

**Proof boundary.** The `draw_claim` contract admits a positive draw only if the claim covers it, the aggregate held stock covers the *entire pending claim*, and crediting the chosen settlement counter fits. It gives the exact debit and credit, proves their sum unchanged, and shows that pending units strictly decrease. For example, with nine held units and five pending on this claim, shipping three leaves six held, of which two remain pending on this claim: four remain for other claims before and after. The `claim_backing` lemma establishes this relation over mathematical naturals. The paired stock change uses `bounded_transfer`. The proofs cover these arithmetic kernels, not the price calculation (which uses checked multiplication), record identity, HTTP authorization, SQL, or delivery of goods or money.

### Try it in Ledger

Run `HUM_DATABASE=:memory: ./hum dev examples/ledger` and use a fresh, never-reused order ID. Ledger tracks orders against the same ten-unit pool as its ordinary reservations. On an untouched database:

```sh
base=http://127.0.0.1:4317
curl -i --json '{"units":5,"unit_cents":57}' "$base/orders/8"  # 201, revision 1
curl -i --json '{"revision":1,"units":3}' "$base/orders/8/fulfill"  # 200, captured 171
curl -i --json '{"revision":1,"units":3}' "$base/orders/8/fulfill"  # 409, stale
curl -i --json '{"revision":2,"units":2}' "$base/orders/8/cancel"   # 200, pending 0
curl -i --json '{"revision":3,"cents":70}' "$base/orders/8/refund"  # 200, outstanding 101
curl -sS "$base/orders/8"  # revision 4
```

Each change checks the submitted revision and conditionally replaces the stored order at that revision. Stock moves also compare the inventory counts and commit in the **same transaction**. If either write loses its comparison, the transaction rolls back. A duplicate ID, an overflowing line price, a stale revision, a shipment larger than the pending claim, or an excessive refund gets `409`. Read the order again after a conflict or lost reply; do not resubmit the same business action with a fresh revision without checking whether it already took effect. Ledger is a shared SQLite example: it does not determine the owner or trustworthiness of an order or its price. Supply server-side prices and enforce access to the order and its inventory before using this pattern with private data.

## What the proof covers {#scope}

The event proof covers the lookup, not authorization, field validation, the HTML renderer, or the host and browser runtimes. A user can still send an action for any binding in their current view. Check access to the underlying resource in your application.

The normal build checks Hum’s contracts locally and trusts prechecked upstream results with `checked=take`. The CLI pins an unofficial toolchain image based on [Rattle revision 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56).

To recheck dependencies on x86-64 Linux, set `RATTLE_HOME` to a local upstream `rattle/` directory with `build/rattle` and `MODULE.bazel`, then run:

```
bazel build --override_module=rattle="$RATTLE_HOME" --config=recheck //examples/desk
```

Review [Rattle’s trust assumptions](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) before relying on a verdict.
