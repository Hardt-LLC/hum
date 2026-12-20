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

## What the proof covers {#scope}

The proof covers the lookup, not authorization, field validation, the HTML renderer, or the host and browser runtimes. A user can still send an action for any binding in their current view. Check access to the underlying resource in your application.

The normal build checks Hum’s contracts locally and trusts prechecked upstream results with `checked=take`. The CLI pins an unofficial toolchain image based on [Rattle revision 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56).

To recheck dependencies on x86-64 Linux, set `RATTLE_HOME` to a local upstream `rattle/` directory with `build/rattle` and `MODULE.bazel`, then run:

```
bazel build --override_module=rattle="$RATTLE_HOME" --config=recheck //examples/desk
```

Review [Rattle’s trust assumptions](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) before relying on a verdict.
