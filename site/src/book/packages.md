# Pin a Rattle library

A Hum package contains Rattle source, not an installer. Hum imports the modules under `src/`, writes its own Bazel rule and records a SHA-256 digest for each module in `hum-packages.lock`. `./hum package` works in native projects without Node.js or npm. Building uses the files under `hum_packages/`; it does not resolve a version or fetch a library.

## Find and install a catalog release {#install}

Every generated project includes the Hum source catalog. Search by name or description, then choose an **exact** version:

```
./hum new --api records-client
cd records-client
./hum package search
./hum package search cursor
./hum package versions hum_records
./hum package install hum_records 0.1.0-alpha.10
./hum package list
```

`search` prints a name, the newest bundled version and a description; `versions` lists the available pins newest first. Neither contacts a registry. The catalog includes:

- `hum_records` (`0.1.0-alpha.11`, `0.1.0-alpha.10`) mounts versioned text records and their SQL migration.
- `hum_csv` (`0.1.0`) writes UTF-8 CSV rows with empty cells, quoted text and embedded line breaks.
- `hum_keyset` (`0.1.0`) pages by immutable positive integer ID and emits a continuation only when another row was found.
- `hum_selection` (`0.1.0`) validates a short list of IDs and returns an exact match in the caller's order.
- `hum_pagination` (`0.1.0`) validates an offset cursor and page size, then borrows a window of an ordered slice.

In `app/BUILD.bazel`, replace `//lib/hum_records` with `//hum_packages/hum_records`. The API starter already uses `hum_records::routes` and `hum_records::MIGRATIONS`; leave the imports alone. For the native records API, create a private directory and set `HUM_NATIVE_SQLITE` to its absolute path as in the [SQLite guide](native.html#sqlite). Run `./hum package verify`, `./hum build` and `./hum serve`. In another terminal, `curl -i --json '{"body":"First edition"}' http://127.0.0.1:4317/records/first` returns `201` on a fresh database. `GET /records/first` returns the stored body.

## Change one pin deliberately {#update}

```
./hum package update hum_records 0.1.0-alpha.11
./hum package verify
./hum build
```

`install` never replaces a pin. `update` changes only an existing catalog pin: it verifies **every installed package**, checks the selected snapshot against the catalog, then publishes the new lock and vendored sources. Modified or untracked files block the change. If only some packages are present, the updated package is installed and other missing pins are left alone. Run `restore` before building to fetch any still missing. Review and commit the lock diff with your application. To select an earlier source version, use the same command with that exact version; changing source does **not** undo database migrations. There are no ranges, floating tags or automatic updates. The two records snapshots are the published sources from Hum alpha.10 and alpha.11 respectively, not two names for the same bytes.

## Use CSV and pagination together {#csv}

```
./hum package install hum_csv 0.1.0
./hum package install hum_pagination 0.1.0
```

Add `//hum_packages/hum_csv` and `//hum_packages/hum_pagination` to `deps` in `app/BUILD.bazel`. For a small compilable consumer, add this route to the API starter after `let mut app = Router::new(Database::new());`, then run `./hum build` and `./hum serve`:

```rt Inside the API starter
app.read("/sample", |_, _| {
    let names = ["Orchard, North", "Market \"A\"", "Hill"];
    let page = hum_pagination::Page::parse(None, Some("2")).unwrap();
    let first = page.window(&names);
    let mut csv = String::new();
    hum_csv::write_row(&mut csv, &["name"]);
    for name in first.items { hum_csv::write_row(&mut csv, &[*name]); }
    Response::text(200, &csv)
});
```

`curl http://127.0.0.1:4317/sample` returns a header and two rows. `write_row` appends to the supplied buffer, quotes every field, doubles literal quotes and ends each row with CRLF. One empty field is `""`; a slice with no fields returns `false` and writes nothing. CSV quoting preserves the text; it is not a spreadsheet formula sanitizer.

For another page, pass `first.next.as_deref()` as the cursor to `Page::parse` **only when `next` is `Some`**. `None` denotes a new first page on input and the last page on output. With request parameters, handle `PageError::Cursor` and `PageError::Size` as bad input rather than using `unwrap`. An absent page size defaults to 25; supplied sizes must be decimal `1` through `100` without padding or signs. Cursors have the form `v1.<offset>`, where the offset is a canonical unsigned decimal index that fits `usize`. A valid cursor past the end returns no rows. This is offset pagination over a stable order, not an authorization token or a snapshot of changing rows.

## Page through a publisher's inventory {#keyset}

Use `./hum package install hum_keyset 0.1.0`, add `//hum_packages/hum_keyset` to your application's `deps`, and run `./hum package verify`. This catalog pin installs and restores offline. Use keysets instead of offsets when rows can appear or disappear between requests.

The [Catalog SQL example](sql.html#groups) ships a working consumer at `GET /brands/inventory`. To try it in a full checkout, start a fresh catalog with a key that grants access to brand 1 (Field Press):

```sh
./hum build examples/catalog
private=$(mktemp -d)
token=$(./hum key editor "$private/keys" --roles brand-1)
HUM_KEYS="$private/keys" HUM_DATABASE="$private/catalog.sqlite" ./hum serve examples/catalog &
server=$!
```

Once it is listening, run these commands in the same shell. This import inserts the larger ID first; the inventory still returns IDs in ascending order.

```sh
base=http://127.0.0.1:4317
curl -sS -H "Authorization: Bearer $token" --json \
  '[{"id":42,"name":"Atlas","rank":0,"brand_id":1},{"id":7,"name":"Field Guide","rank":1,"brand_id":1}]' "$base/items"
curl -sS -H "Authorization: Bearer $token" "$base/brands/inventory?brand_id=1&size=1"
curl -sS -H "Authorization: Bearer $token" "$base/brands/inventory?brand_id=1&size=1&cursor=id1.7"
kill "$server"
```

The first inventory page contains **Field Guide** and `"next":"id1.7"`. The second contains **Atlas** and `"next":null`. In a client, forward the returned cursor with the same brand and stop on `null`. An absent cursor starts a new listing. The route rejects repeated or malformed query values with `400`. Anonymous callers get `401`; a signed-in caller without the selected `brand-<id>` role gets `403`. The new route does not change the access policy of the catalog's existing demonstration routes.

To implement another consumer:

1. Pass optional, **unmodified** query strings to `hum_keyset::Page::parse(cursor, size)`. Reject repeated parameters before parsing. A token is `id1.` followed by a canonical decimal ID from 1 through 9007199254740991 (the exact integer range of Hum's wire format). An explicit size must be `1` through `64` without padding or a sign; absent size means 25. Handle `PageError::Cursor` and `PageError::Size` as bad input.
2. Authorize each request independently. Query with the authorized scope **and** `id > page.after_id()`; sort by unique, immutable `id ASC` and bind `LIMIT page.fetch_limit()`. The lower bound is zero on the first page; the limit includes one lookahead row. Catalog uses its existing `(brand_id,id)` index and constrains IDs to `hum_keyset::MAX_ID`.
3. Call `page.finish(&mut rows, |item| item.id)` before serializing. It validates the rows, removes the lookahead in place and returns `Ok(Some(cursor))` only when another row exists. Empty and exactly full final pages yield `Ok(None)`. An oversized result, an out-of-range ID or keys that do not strictly advance yield `Err(InvalidRows)`; treat this as a server-side query error.

A cursor is a position, not a credential, tenant identifier or snapshot. Deleting its row doesn't invalidate it. Inserts at or below that ID won't move later pages; later inserts can appear, and deleted rows disappear. Use a separate snapshot mechanism if an export must reflect a single instant.

## Fetch a selection in request order {#selection}

Install `./hum package install hum_selection 0.1.0`, add `//hum_packages/hum_selection` to the app's dependencies and run `./hum package verify`.

In [Catalog](https://github.com/Hardt-LLC/hum/blob/main/examples/catalog/src/main.rt), an authorized publisher can request `GET /brands/selection?brand_id=1&id=50&id=10&id=30`. The response lists items 50, 10 and 30 in that order, independent of SQL row order.

1. Authenticate and check the caller's role for the requested brand. Validate other field names separately.
2. `hum_selection::Selection::parse(req.query().fields(), "id")` reads the decoded, repeated `id` fields. Supply 1–16 distinct positive decimal IDs up to `9007199254740991`, without signs or leading zeros.
3. Bind `selection.ids()` in one query **scoped to that brand**. The IDs do not grant access.
4. `selection.ordered(rows, |item| item.id)` reorders the owned rows without cloning them. Missing, extra or duplicate results return `None`. The example returns the same `404` for an absent item and an item outside the authorized brand. It never returns a partial selection.

## Pin another source {#sources}

A local snapshot remains project-relative. For example, place a library at `snapshots/notices/src/lib.rt`, run `./hum package install notices local snapshots/notices` and add `//hum_packages/notices` to the app's `deps`. Absolute paths, `..` and symlinks are not supported. Snapshot the **source**, not a generated build tree.

For GitHub, supply a repository, the full immutable commit and the package directory (`.` for the repository root). For example, in a project that does not already have `hum_records` locked:

```
./hum package install hum_records github Hardt-LLC/hum 63227cda8dea90f99c4bf3866ff692f5847fc8be lib/hum_records
```

This imports the same alpha.10 library as the catalog's `0.1.0-alpha.10`; its `src/lib.rt` has SHA-256 `f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db`. GitHub pins require HTTPS access to `api.github.com` for installation and `raw.githubusercontent.com` for file downloads. No Git checkout, archive extraction or access token is used. Catalog updates never replace a local or GitHub pin.

## Verify offline and restore a clean checkout {#restore}

Commit `hum-packages.lock` and the app's updated `BUILD.bazel`. Commit `hum_packages/` too for builds without restoring first. If you omit it, retain the bundled catalog snapshots or local inputs needed by the lock. Preserve upstream license and notices when redistributing code. Only Rattle modules are imported, not neighboring license files.

Run `./hum package status` to see which reviewed pins are ready to build. It reads the lock, generated build rules and installed module bytes, not the remote registry or original snapshots. `VERIFIED` means the installed package matches its pin. `MISSING` means the whole directory is absent; `ALTERED` means it exists but does not verify. An unexpected entry under `hum_packages/` is `UNTRACKED`. A bad lock or vendor root is `INVALID`; an existing package write directory is `BUSY`. Status only diagnoses: it never edits, restores or updates a package. A checkout without a lock or vendor tree has no locked packages and passes.

`./hum package status --json` prints `{ "ok": true, "entries": [] }` for that empty checkout. For locked packages, each entry includes `name`, `source` and `state` (lowercase); problems include `detail` and `advice`. Both status formats exit nonzero for problems. `./hum doctor` reports the same package problems alongside the environment checks. Use `./hum package status --json` when automation needs **only** the dependency verdict, independent of Docker availability.

```
./hum package list
./hum package restore
./hum package verify
```

`list` reads the lock. `verify` checks the exact installed set, module digests and generated build rules **without network access**. `restore` verifies installed packages first, then recreates *missing packages* from their locked sources. Catalog restores work offline using the matching reviewed snapshot; GitHub restores download files from the exact commit. If all packages are already installed, neither the network nor the input snapshots are needed. Offline package resolution does not install the compiler image or runtime dependencies. Existing v1 local and GitHub locks need no migration.

Restore never repairs modified files in place or silently changes the lock. Inspect any reported drift. To discard edits, move the entire affected package directory **outside** `hum_packages/` and run `restore`. Recover the original bytes of a changed input snapshot first. Simultaneous writers are refused. After a killed writer, confirm no package command is running, move `.hum-package-write` out of the project if present, then run `restore`.

The lock is a review boundary, not a publisher signature. Review the source and lock together and build in a trusted workspace. Hum does not execute upstream build files, hooks or install scripts. Packages must have `src/lib.rt`; only `.rt` files and nonempty module directories with lowercase ASCII identifier names are supported below `src/`. The generated library depends on Hum and Rattle's standard library only. There is no version solver, transitive installation or native build step. Each library is limited to 256 modules, 1 MiB per module and 8 MiB total.
