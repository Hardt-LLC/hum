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

Two more total functions check steps in the [HTTP router](http.html#routes). Hum starts a rank at one, then appends a bit for each segment. A literal adds a one; a capture adds a zero. For example, `/teams/new` has rank seven (binary `111`), while `/teams/:id` has rank six (`110`). Both match `/teams/new`, but the literal wins when both support the requested method.

`extend` returns twice the old rank plus the bit if and only if the bit is zero or one and the old rank is below 2³¹. That keeps the leading bit intact through 31 segments. `prefer` returns a candidate if and only if the method matches and its rank is strictly higher than the previous best. These contracts do not prove that a path was parsed or matched correctly.

## Stored state changes {#commit}

`commit_size` accepts a proposed [snapshot replacement](state.html#commit) if and only if its response status is 200–399, the snapshot has 1–65,536 bytes, and the snapshot and encoded reply fit in 2 MiB with their separating tab. The result is the exact combined byte count. The reply already includes its newline. A rejected proposal cannot be emitted as a new snapshot by this check.

This arithmetic proof does not establish the meaning of an application's snapshot, the rollback implementation, SQL transaction semantics or durability on disk. Those boundaries also need integration tests.

## Identity, roles and SQL decisions {#access}

Three total functions check decisions at the boundary between an HTTP worker and the host:

- `identity` accepts an anonymous request only if its session flag is false and its role field is empty. A nonempty user ID may take up to 128 bytes and the combined roles up to 783 bytes. The decoder separately validates the characters and individual fields.
- `grants` accepts a particular role exactly when there is a principal, the zero-based slot is below 16, the role occupies 1–48 bytes and its bytes equal the requested role. `req.has_role` checks the roles supplied by the host, not the form or query string.
- `sql_status` preserves a clean response and any explicit error. A failed transaction paired with a status below 400 becomes 500. A handler cannot restore a commit-eligible status by ignoring an error recorded by the SQL handle.

These are predicates over the values passed to them. They do not prove that the host verified a credential, supplied the right roles, or committed the requested database operation. Check [identity policy](identity.html) and [transaction behavior](sql.html#transactions) separately.

## What the proof covers {#scope}

The event proof covers the lookup, not authorization, field validation, the HTML renderer, or the host and browser runtimes. A user can still send an action for any binding in their current view. Check access to the underlying resource in your application.

The normal build checks Hum’s contracts locally and trusts prechecked upstream results with `checked=take`. The CLI pins an unofficial toolchain image based on [Rattle revision 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56).

To recheck dependencies on x86-64 Linux, set `RATTLE_HOME` to a local upstream `rattle/` directory with `build/rattle` and `MODULE.bazel`, then run:

```
bazel build --override_module=rattle="$RATTLE_HOME" --config=recheck //examples/desk
```

Review [Rattle’s trust assumptions](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) before relying on a verdict.
