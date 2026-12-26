# SQL databases

Use a SQL router when your application needs tables, joins or atomic updates across rows. Use typed columns for reads, joins and writes, or static SQL for more complex statements. Both paths bind values through the request’s database connection and commit before reporting success.

## Run the ledger {#ledger}

From the framework checkout, start the example with a new database. Use Node 24.16+ LTS or 26.1+ with the built-in `node:sqlite` module. Hum refuses SQL mode on drivers that truncate text at an embedded NUL. No database server or package install is needed.

```
HUM_DATABASE=.hum/data/expenses.sqlite ./hum dev examples/ledger
```

The ledger starts with 10,000 cents. In another terminal, record an expense and list the entries:

```
curl -i http://127.0.0.1:4317/entries -H 'Content-Type: application/json' -d '{"memo":"Paper","cents":750}'
curl http://127.0.0.1:4317/entries
```

The first call returns `201` with `{"id":1,"memo":"Paper","cents":750}`. `GET /entries` and `GET /` list the newest 64 expenses, newest first. An expense that exceeds the remaining balance returns `409`; neither the entry nor a budget change survives. Stop and restart the same command to see the committed entries again. Choose `HUM_DATABASE=:memory:` for a fresh, disposable ledger each time.

To reverse part of an expense, read `GET /entries/:id` and submit the quoted balances with `POST /entries/:id/refunds`. The [refund walkthrough](state.html#refunds) shows how a checked transfer and a database transaction reject stale quotes without crediting the budget twice.

## Build a versioned records API {#records}

Start a standalone service with the [installed generator](deployment.html#install), or use `./hum new` from a checkout. The [API archive](../hum-api.tar.gz) contains the same app, local package and tests without the optional CI workflow.

```
hum new --api --ci records
cd records
./hum test
./hum dev
```

The default service uses SQLite. In a second terminal try two edits based on the same revision:

```
base=http://127.0.0.1:4317/records
curl -i --json '{"body":"Draft"}' "$base/cover"
curl -i -X PUT --json '{"body":"First edit","revision":1}' "$base/cover"
curl -i -X PUT --json '{"body":"Late edit","revision":1}' "$base/cover"
curl -i "$base/cover"
```

Creation returns `201` and revision `1`. The first edit returns `200` and revision `2`. The late edit returns `409`; the final read still says `First edit`. Reopen the record before editing again. Keys are case-sensitive and use 1–64 ASCII letters, digits, hyphens or underscores. A body must have 1–2,000 characters after trimming.

```
curl -i --json '{"revision":2}' "$base/cover/move/front"
curl -i -X DELETE --json '{"revision":1}' "$base/front"
```

Moving a record reserves the old key and creates the new record at revision `1`. An occupied destination causes a `409` and rolls back both changes. Deletion returns `204`. Deleted and moved keys read as `404` but cannot be reused: a stale editor can never change a different record under its old name. These reserved keys consume storage.

## Reuse a route package {#package}

The starter’s `app/BUILD.bazel` depends on `//lib/hum_records` alongside `//lib/hum`. The [library](https://github.com/Hardt-LLC/hum/blob/main/lib/hum_records/src/lib.rt) owns the SQL and handlers. The [binary](https://github.com/Hardt-LLC/hum/blob/main/examples/api/src/main.rt) chooses their prefix, access policy and transport:

```rt
use hum::{Database, Router};
use hum_records::{MIGRATIONS, routes};

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Database::new());
    app.group("/records", routes);
    app.run_sql(MIGRATIONS)
}
```

In another project copy `lib/hum_records` and add its dependency label. For an existing database, append `Migration::History(MIGRATIONS)` to the existing [migration sequence](#migrations), never replace old steps. All mounts use the same table. Everyone admitted to the starter can read and change all records. Use [a guarded group](http.html#guards) to restrict access, or add ownership checks in the package for per-record rules. Review `tests/records.test.mjs` before changing key or conflict behavior.

The generated binary also supports [native PostgreSQL](native.html#postgres). Use a fresh dedicated database for each app. Running `./hum test` uses temporary data, not your development database.

## Declare migrations {#migrations}

Give every schema change or seed statement a unique ID. Each pair contains one statement; steps run in declaration order. A new database and its history are published only after the whole migration batch succeeds. On restart Hum checks the exact ordered history, including SQL text, skips steps already recorded and applies the entire remaining suffix in one transaction. A syntax error, failed constraint, missing ID, reorder or edit prevents startup; it never resets existing data. Fix an unapplied step or append a new step rather than editing a committed one.

```rt app/src/main.rt
#![dialect(Rust)]

use hum::{Database, Json, Request, Response, Router};

fn list(db: &Database, _: &Request) -> Response {
    match db.query("SELECT id,body FROM notes ORDER BY id LIMIT 40", vec![]) {
        Ok(rows) => Response::json(200, Json::Array(rows)),
        Err(error) => error,
    }
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Database::new());
    app.read("/notes", list);
    app.run_sql(&[
        ("notes", "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT"),
        ("first-note", "INSERT INTO notes(body) VALUES ('Welcome')"),
    ])
}
```

IDs are 1–64 ASCII letters, digits, hyphens or underscores. Up to 128 steps fit in one 65,536-byte JSON migration declaration. Migrations accept `CREATE TABLE`, `CREATE INDEX`, `CREATE UNIQUE INDEX`, `ALTER TABLE`, `DROP TABLE`, `DROP INDEX` and the write statements below. The migration ledger belongs to Hum. Use a separate file from a [snapshot router](state.html#snapshot); there is no automatic conversion. Keep the database in a private directory on a local filesystem that supports SQLite locks and hard links. Stop the host before backing it up or replacing it.

Use `./hum build examples/ledger` followed by `./hum migrate examples/ledger` to check the compiled migration history and apply any pending steps before serving. The command opens the same database as `./hum serve` and exits without starting a listener. The ledger uses SQLite syntax. For an example that runs on SQLite and [PostgreSQL](postgres.html), see [Dispatch](dispatch-app.html).

To inspect the compiled plan without changing anything, stop any SQLite owner and run:

```
./hum build examples/ledger
./hum migrate examples/ledger --status
./hum migrate examples/ledger --plan
./hum migrate examples/ledger --check
```

All three commands validate that the stored position, ID and SQL of each applied step match the compiled prefix. `--plan` prints JSON containing the `applied` count and the ordered `pending` steps with their exact SQL. A missing SQLite file stays missing; an empty PostgreSQL database gets no tables. `--status` lists the applied and pending IDs. `--check` also exits `2` when changes are pending, `0` when current and `1` on an inspection failure. No inspection command executes the pending SQL or predicts whether it will succeed. Rebuild after editing the migration list. A new deployment may change the history after inspection; startup always checks again.

## Define typed columns and schema {#schema}

Declare each table and column once in application code. The SQL and jobs starters set `const_eval = True` in the `rattle_binary` rule in `app/BUILD.bazel`. Include it in your own rule to call Hum constructors in constants. Integer columns bind `i64` values within the safe integer range below; use `i64::from(n)` for a `u32` field. Text columns bind `&str`. The declaration describes the database; it does not inspect the live schema.

```rt Application declarations
use hum::query::{Column, Definition, Integer, Migration, Order, Table, Text};

const NOTES: Table = Table::new("notes");
const ID: Integer = NOTES.integer("id");
const BODY: Text = NOTES.text("body");
const FIELDS: &[Column] = &[ID.column(), BODY.column()];
const NOTES_V1: &[Definition] = &[ID.column().primary_key(), BODY.column().required()];
```

For a **new** table, register `Migration::Create`, or [`Migration::CreateRelated`](#foreign-keys) when the table references another. Definitions produce `BIGINT` or `TEXT`; choose `primary_key()`, `required()` or `optional()` on each column. A primary key is non-null. Supply its value on insert: this schema does not generate IDs. Use a static migration for engine-specific types, composite primary keys or constraints not covered by the builder.

```rt Inside main, after registering routes
app.run_schema(&[
    Migration::Create("notes-v1", NOTES, NOTES_V1),
    Migration::Sql("notes-body-index", "CREATE INDEX notes_body ON notes(body)"),
])
```

Already deployed a migration list? Put `Migration::History(MIGRATIONS)` first and append steps for **new** changes. Do not regenerate historical SQL, even if it would create the same table. Freeze the definition array and column names used by each published `Create` step. Later changes get their own ID and statement. `run_schema_jobs` accepts the same steps and a job handler; include `Migration::History(JOB_MIGRATIONS)` at its original position.

## Declare a model {#models}

A model pairs a Rattle field with a typed column. Declare the projection once, then select or insert whole records. `String` maps to a text column, `i64` to an integer. `Option` makes a field nullable. An unexpected type, missing column or out-of-range integer fails the request rather than silently filling in a default.

```rt
use hum::query::Model;

hum::model! {
    struct Note(NOTES) { id: i64 => ID, body: String => BODY }
}
```

```rt Inside a write handler returning Result<_, Response>
let note = Note { id: 42, body: "Mark the crossing".to_string() };
db.insert_model(&note)?;
let notes = db.select(Note::select().filter(ID.ge(40)).limit(10))?;
```

A model does not modify a schema. Keep the original `Create` step unchanged and append one named step per change. A nullable addition uses `column.add_nullable()`. For a required column use `add_default` with a literal of the right type so existing rows can be upgraded. SQLite uses its 64-bit `INTEGER` spelling for integer additions, including on `STRICT` tables. PostgreSQL uses `BIGINT`.

```rt After the original table definition
const RANK: Integer = NOTES.integer("display_rank");
app.run_schema(&[
    Migration::Create("notes-v1", NOTES, NOTES_V1),
    Migration::Sql("notes-body-index", "CREATE INDEX notes_body ON notes(body)"),
    Migration::AddColumn("rank", NOTES, RANK.add_default(0)),
    Migration::Index("rank-id", "notes_rank_id", NOTES, &[RANK.column(), ID.column()]),
])
```

`Migration::Index` adds a non-unique index. To leave out rows with a null foreign key, append `Migration::IndexNotNull` instead. For example, the catalog indexes `(brand_id, name)` only for items that have a publisher:

```rt Inside the catalog migration sequence
Migration::IndexNotNull("published-name-index", "catalog_published_name", ITEMS,
    &[ITEM_BRAND.column(), NAME.column()], ITEM_BRAND.column()),
```

For portability, use 1–32 distinct columns from one table. `Migration::Index` still accepts up to 64 for existing SQLite projects. `Migration::IndexNotNull` accepts at most 32. Its final argument names a column on the same table: only rows where it `IS NOT NULL` enter the index. This does not change which values an application can insert. Use a fresh migration ID; never replace a previously applied full index step with a partial one.

Use `Migration::UniqueIndex` when an identifier is unique **within a tenant**, not globally. For example, a brand may annotate a featured item once, while other brands can annotate the same item:

```rt Inside the catalog migration sequence
Migration::UniqueIndex("feature-note-key", "catalog_feature_note_key", NOTES,
    &[NOTE_BRAND.column(), NOTE_ITEM.column()]),
```

Supply 1–32 distinct columns from the indexed table, in lookup order. Use non-null columns for identifiers: SQLite and PostgreSQL both permit multiple tuples containing nulls in a unique index. Adding this index to an existing table fails the migration transaction if duplicate non-null tuples already exist. Resolve duplicates before deploying; the migration does not discard them. A unique index constrains future writes, so it is not eligible for older binaries' reviewed additive-schema compatibility mode.

## Declare and query a foreign key {#foreign-keys}

The catalog lets each reader brand bookmark one feature note. The note is identified by **both** the brand that wrote it and the item it describes. Define that relationship once, with child columns on the left:

```rt Using the catalog declarations
use hum::query::ForeignKey;

fn bookmark_note() -> ForeignKey {
    BOOKMARKS.references(NOTES, SAVED_BRAND.matches(NOTE_BRAND).and(SAVED_ITEM.matches(NOTE_ITEM)))
        .on_delete_cascade()
}
```

The bookmarked note must exist, as must the reader. Register both foreign keys when creating the child table, **after** declaring their targets. Here `BRAND_ID` is an earlier typed primary key and `feature-note-key` is the existing typed unique index on `(NOTE_BRAND, NOTE_ITEM)`.

```rt Inside the catalog migration sequence
Migration::CreateRelated("bookmarks", BOOKMARKS,
    &[READER.column().primary_key(), SAVED_BRAND.column().required(), SAVED_ITEM.column().required()],
    &[BOOKMARKS.references(BRANDS, READER.matches(BRAND_ID)), bookmark_note()]),
Migration::Index("bookmark-note-index", "catalog_bookmark_note", BOOKMARKS,
    &[SAVED_BRAND.column(), SAVED_ITEM.column()]),
```

Without `on_delete_cascade()`, deleting a referenced parent fails while children remain. With it, the database deletes just the matching child rows in the same transaction. Index the child columns for lookups and cascades. Use `required()` for every component of a mandatory reference: with the default SQL null semantics, **any** null component exempts that row from the foreign key and it will not match an equality join.

A reference takes one typed equality or two `.and(...)` equalities between the same two distinct tables. Column kinds must match within each equality; a pair can combine a text tenant with an integer local ID. The child definition must declare the referenced child columns with those types. `CreateRelated` takes 1–64 references. Repeating a column on either side of a pair, or declaring two references with the same set of child columns, is rejected. An earlier `Create`/`CreateRelated` primary key or `UniqueIndex` must cover exactly the referenced parent columns **in order**, with matching types. A non-unique index, a unique index on a wider tuple, or a declaration later in the list is not sufficient.

Hum checks typed migration declarations, not a live schema. It cannot discover constraints in `History` or `Sql`, or infer later changes made by raw SQL. For a legacy parent, keep its history intact and append an appropriate typed unique index or use a static child migration. Keep declared types and text collations consistent with the database. Creating a foreign key does not retrofit constraints onto existing child tables: use a separately reviewed migration to upgrade one.

`bookmark_note().join_parent()` is an inner join from bookmarks to their notes. `bookmark_note().left_join_children()` starts at notes and keeps notes with no bookmarks. Both reuse the full key and work with aliased projections or `models`; reversing the direction never drops the tenant component.

After [adding a note](#tenant-joins), save it and page through bookmarks:

```sh
curl -i --json '{"reader_id":1,"brand_id":1,"item_id":17}' "$base/brands/bookmarks"
curl "$base/brands/bookmarks?size=8"
```

`POST` returns `201`. Like a direct `insert_model`, a duplicate reader, unknown reader, or missing note pair fails the request with `500` and inserts nothing. `GET` returns `reader_id`, `brand_id`, `item_id` and `note`, ordered by reader; pass the last `reader_id` as `after_id`. Replacing a feature removes its note and the bookmarks on that note, not bookmarks on the same item in other brands. These demo routes have no access control.

## Query with typed columns {#queries}

```rt Inside handlers returning Result<_, Response>
let rows = db.select(NOTES.select(FIELDS).filter(ID.gt(after))
    .order_by(ID.column(), Order::Asc).limit(40))?;

// Each write needs &mut Database. Supply an explicit ID on both drivers.
db.insert(NOTES, vec![ID.set(id), BODY.set(body)])?;
let changed = db.update(NOTES, vec![BODY.set(replacement)], vec![ID.eq(id)])?;
let removed = db.delete(NOTES, vec![ID.eq(id)])?;
```

`select` takes `&Database` and returns named JSON rows for an untyped projection, or decoded values for a model query. Repeated `filter` calls mean `AND`. To combine conditions, pass a slice to `Predicate::any` (`OR`) or `Predicate::all` (`AND`). Groups may nest up to 16 levels; the entire filter has at most 64 leaf conditions. Empty groups are errors, never whole-table writes. The same predicates work with `update` and `delete`.

```rt Inside a handler
use hum::query::Predicate;

let alternatives = [ID.eq(id), BODY.contains(title)];
let rows = db.select(NOTES.select(FIELDS).filter(Predicate::any(&alternatives)).filter(ID.gt(0))
    .order_by(BODY.column(), Order::Asc).then_by(ID.column(), Order::Desc).limit(40))?;
```

`order_by` sets the primary order, replacing prior sort keys; `then_by` appends a distinct key with its own direction. For predictable ties finish with a key unique in the result. Multi-key sorts place nulls first on both engines; text collation still follows your database. `limit` takes 0–256 rows. Writes return the number of changed rows. Both column types support `set`, `eq`, `lt` and `gt`. Integer columns also support `le`, `ge`, and `subtract(n)` as an atomic update assignment. Use `column().clear()` to bind null, and `column().is_null()` or `is_not_null()` to test for null. The database enforces constraints, including non-nullability. For self-joins or conditions beyond the typed queries below, use static SQL.

`BODY.contains(title)` searches for a nonempty literal substring. Pass the text itself: Hum escapes `%`, `_` and `!` and binds a single `LIKE` pattern. Case matching follows the database (normally ASCII case-insensitive on SQLite and case-sensitive on PostgreSQL). Skip the predicate for an empty search. A leading wildcard can require scanning the table.

Names must be unquoted lower-case ASCII identifiers of at most 63 bytes: start with a letter or underscore, then use letters, digits or underscores. Avoid SQL keywords on both engines. The portable builder also excludes system names, `pg_`, `sqlite_` and `regproc` prefixes, and database control words such as `owner`, `schema`, `trigger` and `rule`. Use a name like `owner_id` instead.

The builder rejects foreign columns, duplicate projections or assignments, empty projections and writes without assignments where required. Updates and deletes require at least one predicate; an intentional whole-table operation needs a reviewed static statement. A builder accepts up to 64 columns or predicates per list and the usual per-call limits below. A rejected call fails the request even if the handler ignores its result.

## Query a generated collection {#generated-queries}

A project created with `hum generate models` keeps its ordinary CRUD routes and adds read-only query routes. Open `/docs` for the fields, references and page limits of your own collections. For example, suppose `tasks` declares `title:text`, `done:bool`, `points:integer` and `project_id:ref:projects`:

```sh
base=http://127.0.0.1:4317
curl "$base/tasks/_query/rows?eq_project_id=7&eq_done=false&min_points=3&max_points=8&sort=points&dir=desc&size=2"
curl "$base/tasks/_query/summary?eq_project_id=7&eq_done=false&min_points=3&max_points=8&measure=points"
```

`eq_FIELD` selects an exact value. Text follows the same trimming and 200-character limit as writes; booleans use `true` or `false`, and references use positive IDs. `min_FIELD` and `max_FIELD` are inclusive bounds for declared integers, `id` and `revision`. You can combine predicates; a row must satisfy **all** of them. Unknown parameters, duplicate values and invalid types return `400` rather than silently broadening a query.

For text containing line breaks or other controls, use `hex_FIELD` **instead of** `eq_FIELD`. Supply the exact stored UTF-8 bytes as hexadecimal digits: `hex_title=610a62` matches `a`, a line feed and `b`. The URL decoder still rejects control characters, even percent-encoded. Supplying both forms is an error.

`sort` accepts one field, including `id` (the default) or `revision`. `dir` is `asc` (the default) or `desc`. Ties are ordered by ID in the same direction; text ordering follows the database collation. The response has `items` and `next`. For example, `"next":{"after_id":42,"after_value":"5"}` means that the last delivered task had 5 points and ID 42. For the next page keep the same filters, sort and direction and send **both** cursor fields:

```sh
curl "$base/tasks/_query/rows?eq_project_id=7&eq_done=false&min_points=3&max_points=8&sort=points&dir=desc&size=2&after_id=42&after_value=5"
```

When sorting by ID or by a field constrained to a single value with `eq_FIELD` or `hex_FIELD`, `next` contains only `after_id`. Replace the previous cursor with exactly the fields returned. Text cursors are already hexadecimal UTF-8. Use `URLSearchParams` or equivalent form encoding; stop when `next` is `null`. If the next target would exceed 4,096 bytes, the server returns `400` rather than a cursor you cannot follow. Shorten the filters or sort by ID. Page size is bounded per collection so even escaped text fits the database reply. Each page is a separate read: editing a sort or filter value between requests may move the record. The original `GET /tasks?after=...` endpoint continues to use its own `next_after` cursor.

`_query/summary` summarizes every matching row, not just one page. It accepts the same filters, but no page or sort parameters. `measure` can be a declared integer, `id` (default) or `revision`. A result such as `{"count":3,"min":3,"max":8,"sum":16}` describes the whole filtered set. With no matches, `count` is zero and the other values are null. A sum outside the JSON safe-integer range fails the request rather than returning a rounded result.

```sh
curl "$base/tasks/42/_parent/project_id"                 # the project referenced by task 42
curl "$base/projects/7/_children/tasks/project_id?size=2" # tasks pointing to project 7 via project_id
```

A parent lookup returns one record. The reverse lookup returns the child collection's usual `{items,next_after}` page in ascending ID order; pass `after` to continue. The field in the URL distinguishes, for example, a task's source project from its destination project. An existing parent with no matching children returns an empty page. A missing record or unknown relationship returns `404`.

## Search children by parent text {#related-search}

In new model projects, `GET /tasks/_query/related/project_id` joins tasks to projects through that specific reference. It returns **child records** in ascending ID order. `parent_q` matches a literal substring in any text field on the parent; `q` does the same on the child when it has text fields. Add `eq_FIELD` for an exact match on any declared child field. For multiline text use `hex_FIELD` instead, with the same UTF-8 encoding as the rows endpoint. For example:

```sh
curl -G "$base/tasks/_query/related/project_id" \
  --data-urlencode 'parent_q=Warehouse' --data-urlencode 'q=stock' \
  --data-urlencode 'eq_done=false' --data-urlencode 'size=10'
```

Nonempty conditions combine with AND. Empty form inputs are skipped. Terms use the database’s `LIKE` case rules, but `%`, `_` and `!` are literal. The server binds values, caps text at 200 characters and rejects unknown parameters. A response contains `items` and `next`: pass `next.after_id` as `after_id` with the same filters, stopping at `next:null`. The page limits are those of the child model; the join does not return the parent’s columns. An unknown reference, or one without any searchable parent text, returns `404`. On a generated admin project both model roles are required, including for searches without `parent_q`.

## Transfer generated admin records {#admin-transfer}

The [dashboard transfer screen](first-app.html#admin) exports JSON that can be submitted unchanged to the same model’s importer. To script a single batch with an authorized operator key:

```sh
curl --fail -H "Authorization: Bearer $KEY" "$base/admin/tasks/_export?size=1" > tasks.json
curl -i -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @tasks.json "$base/admin/tasks/_import"
```

`_export` accepts an optional exclusive `after` ID and `size`; the dashboard’s **Next export batch** link manages this cursor. An empty export means there are no further records; importing an empty array is rejected. The maximum batch size is shown at `/admin/tasks/_transfer`. The limit accounts for field width, reference checks, form encoding and per-request SQL calls. A successful import returns `303` to the collection; a malformed row returns `422`, and a missing parent returns `409`. Neither error commits a prefix of the batch. Exported objects contain foreign keys but no record IDs or revisions. Do not use these endpoints to restore a database or assume IDs match across projects.

## Read a relation and page through ties {#relations}

Suppose `catalog_items.brand_id` references `catalog_brands.id`. Use `inner_join` for items with a matching brand. Use `left_join` to keep unbranded items, with JSON `null` in the selected brand fields. Build the join key with `left_column.matches(right_column)`: both must be `Integer`, or both `Text`. Each must belong to its declared side. The tables must be distinct.

```rt Using the catalog declarations
use hum::query::Keyset;

let relation = ITEMS.left_join(BRANDS, ITEM_BRAND.matches(BRAND_ID));
let fields = [(ID.column(), "id"), (NAME.column(), "name"), (RANK.column(), "rank"),
              (BRAND_ID.column(), "brand_id"), (BRAND_NAME.column(), "brand_name")];
let rows = db.select(relation.select(&fields)
    .page(Keyset::Pair(RANK, ID, after), Order::Asc, 20))?;
```

Each `(column, name)` gives one qualified source column and its output name. This keeps `catalog_items.name` and `catalog_brands.name` distinct in JSON. Repeated labels, repeated source columns and columns from outside the relation fail the request. Filters apply **after** the join: filtering a right-side value for equality removes unmatched rows, even in a left join.

For additional tables, call `inner_join` or `left_join` on the select. Each join starts at a table already in scope and adds a new, distinct table (64 tables total). Aliased projections, filters and ordering can use all joined tables. Model pairs and paged collections keep their fixed shape; do not add joins to those queries. The catalog’s feature board selects the recommending brand as well as the item, even when that brand is not its publisher:

```rt Inside the catalog
let fields = [(BRAND_NAME.column(), "brand"), (NAME.column(), "item"), (RANK.column(), "rank")];
let rows = db.select(BRANDS.inner_join(FEATURES, BRAND_ID.matches(FEATURE_BRAND)).select(&fields)
    .inner_join(ITEMS, FEATURE_ITEM.matches(ID)).order_by(RANK.column(), Order::Desc)
    .then_by(BRAND_ID.column(), Order::Asc).then_by(ID.column(), Order::Asc).limit(32))?;
```

After [featuring items](#through), try `/brands/feature-board?match=Field%20Press&min_rank=1`. The bound `match` value must equal either the brand or item name; `min_rank` applies to both alternatives. `size` is 1–32.

For a non-null, unique integer key, use `.page(Keyset::Id(ID, after_id), Order::Asc, size)`. For non-unique display ranks, use `Keyset::Pair(RANK, ID, after)`: equal ranks are ordered by ID, not by insertion order. Start with `None`. For the next page pass `Some(last_id)` or `Some((last_rank, last_id))` from the last row returned. `Desc` reverses **both** keys and the exclusive cursor comparison. Keep the same order and filters for subsequent requests; an empty page means there are no further matches.

`page` supplies the order and limit; do not combine it with `order_by` or `limit`. Page sizes are 1–256 and the bound limit and cursor values count toward the 64-parameter maximum. Use non-null, immutable key columns with a unique final ID **in the result**, not just in one input table. For example, page a one-to-many join by the child ID, not the repeated parent ID. The builder checks ownership but cannot inspect a live uniqueness constraint. Index the ordering columns. Pages are separate requests, not one frozen snapshot: new rows before a cursor do not shift a later page, but changes to key values can move rows across it.

## Limit a request to one workspace {#row-scope}

The [Triage starter](triage.html#access) does this for you on workspace routes. For another SQL app, first verify membership and the required role in a root route provider. Only then call `db.scope_workspace("workspaces", verified_id)?;` with your root table name and its positive integer ID. This sets a row filter, **not** a permission check. Never trust an ID from a form or URL without checking access.

The scope lasts for the rest of the request transaction. It uses `workspaces.id` on the named table and `team_id` everywhere else. Give each child table a non-null integer `team_id` and include it in local keys, foreign keys and uniqueness constraints. The following calls assume the provider already verified the caller and set the scope:

```rt Read and update one team's notes
let counts = db.query("SELECT COUNT(*) AS total FROM notes", vec![])?;
db.execute("INSERT INTO notes(id,body) VALUES (?,?)", vec![Json::u32(id), Json::string(body)])?;
db.execute("UPDATE notes SET body = ? WHERE id = ?", vec![Json::string(edit), Json::u32(id)])?;
```

- Hum binds the workspace ID on each table before joins, aggregates, ordering and limits. Use simple lowercase table and column names, `JOIN` or `LEFT JOIN` with `ON`, and parenthesized `SELECT` subqueries. Bind input with `?`.
- Inserts use an explicit column list **without** `team_id` and either `VALUES` or `SELECT`. Hum supplies the ID on each row. `ON CONFLICT(team_id, …) DO NOTHING` can handle a local duplicate. Create the root row before setting a scope.
- Updates and deletes need a `WHERE` clause. Hum groups it before adding the workspace filter, even with `OR`. A scope cannot be changed, and ownership columns cannot be reassigned.
- The same rules apply to static SQL, typed builders and each statement in a batch. Generated bindings count toward the [statement limits](#transactions). Unsupported forms such as comma joins, derived tables, `UNION`, `UPDATE FROM` and conflict updates fail the transaction, even if the handler ignores the error. Simplify the SQL rather than removing the provider.

This is an application guard for accidental omissions, not database row-level security. Review schema changes, functions, views, triggers, cascades and any code that runs before authorization or on a different connection. Unscoped apps, account directories and migrations do not inherit a workspace filter.

## Match a tenant and its local key {#tenant-joins}

A feature note belongs to the pair `(brand_id, item_id)`. Joining only on `item_id` would return another brand's note. Combine two typed equalities with `.and(...)` to place **both** in the join's `ON` clause:

```rt Inside the catalog
let key = FEATURE_BRAND.matches(NOTE_BRAND).and(FEATURE_ITEM.matches(NOTE_ITEM));
let fields = [(FEATURE_BRAND.column(), "brand_id"), (FEATURE_ITEM.column(), "item_id"),
              (NOTE_BODY.column(), "note")];
let rows = db.select(FEATURES.left_join(NOTES, key).select(&fields)
    .filter(FEATURE_BRAND.eq(brand_id)).page(Keyset::Id(FEATURE_ITEM, after_id), Order::Asc, 32))?;
```

The left-side filter chooses one brand's features. The join then looks for that brand's own note. An unannotated feature has `"note":null`, even when another brand has a note for the same item. Within this brand, `item_id` uniquely orders the results. In an authenticated application derive the brand from the caller's permissions; matching a tenant key prevents a wrong join, not unauthorized access to the endpoint.

After [featuring an item](#through), try:

```sh
base=http://127.0.0.1:4317
curl -i --json '{"brand_id":1,"item_id":17,"note":"Spring selection"}' "$base/brands/feature-notes"
curl "$base/brands/feature-notes?brand_id=1&size=8"
```

`POST` returns `201`, or `409` if the feature is missing or already has a note. Replacing the feature removes its note. `GET` requires `brand_id`; `size` is 1–64 and `after_id` is the exclusive last item ID. The demo accepts the brand ID from the request and has no access control.

Each equality compares two integers or two text columns; the two equalities can use different types. Both must run from **the same left table to the same right table**, with distinct columns on each side. A null in either component never matches, even against another null. The same key works with inner joins, chained joins, `models`, and `exists`/`not_exists`. Models must declare both key components; each comparison in an existence predicate consumes one filter leaf. Output aliases must still be distinct. Paged `collection` and `through` queries require a single integer parent key. Use static SQL for self-joins, three or more key components, or null-safe equality.

## Import a shipment atomically {#batches}

`insert_many` takes a table and a vector of rows. Put the same typed assignments, in the same order, in every row. For a missing value bind null explicitly with `column().clear()` rather than omitting the assignment. The entire batch goes into **one** `INSERT` with bound values; it is not split or retried. The result is the total number inserted.

```rt Inside a catalog write handler
let inserted = db.insert_many(ITEMS, vec![
    vec![ID.set(4), NAME.set("Loose leaf"), RANK.set(1), ITEM_BRAND.column().clear()],
    vec![ID.set(17), NAME.set("Almanac"), RANK.set(1), ITEM_BRAND.set(1)],
])?;
```

A batch must have at least one row and one assignment per row. The 64-binding limit applies to the **whole** statement: four columns allow up to 16 rows. An empty or mismatched row, a duplicate or foreign column, an update-only assignment such as `subtract`, or an oversized batch fails the request without writing a prefix. A database constraint failure rolls back the request too.

Try the catalog with its own fresh database. It includes brand 1, **Field Press**. The import endpoint accepts a JSON array; each item has a positive `id`, a `name`, a nonnegative display `rank` and a positive or null `brand_id`.

```
HUM_DATABASE=.hum/data/catalog.sqlite ./hum dev examples/catalog
```

```
curl -i http://127.0.0.1:4317/items -H 'Content-Type: application/json' \
  -d '[{"id":4,"name":"Loose leaf","rank":1,"brand_id":null},{"id":17,"name":"Almanac","rank":1,"brand_id":1}]'
curl 'http://127.0.0.1:4317/items?size=1'
curl 'http://127.0.0.1:4317/items?size=1&after_rank=1&after_id=4'
curl 'http://127.0.0.1:4317/items/branded?order=desc'
```

The first page contains **Loose leaf** with a null `brand_name`; the next contains **Almanac** from Field Press. `/items/branded` excludes unbranded items. The example accepts pages up to 256 items, fetching at most 32 rows per call within the same read transaction so even fully escaped names fit the SQL reply limit. The same example and migration history run on [PostgreSQL](postgres.html).

## Join models and calculate totals {#groups}

The [catalog source](https://github.com/Hardt-LLC/hum/blob/main/examples/catalog/src/main.rt) declares `Item` and `Brand` models. Try `/items/related` for nested records, `/brands` for the parent list and `/items/stats?min_rank=1` for totals by brand.

```rt In the catalog
let pairs = db.select(ITEMS.left_join(BRANDS, ITEM_BRAND.matches(BRAND_ID))
    .models::<Item, Brand>().limit(32))?;
let groups = db.select(ITEM_BRAND.group_stats(RANK).filter(RANK.ge(1)).limit(32))?;
```

The join returns one `(Item, Option<Brand>)` per SQL row in a single query. Both models must include their join keys. A missing right-hand key means `None` on a left join; a nullable attribute alone never does.

Group on an integer or text column. Each group has `key`, `rows`, `count`, `min`, `max` and `total`. `rows` counts all rows; `count` counts non-null measures. A group with no measures has null extrema and total. Null keys sort first. Totals accumulate exactly before the final safe-integer check. Filter before grouping, order by the group key and use `limit`, not a row cursor.

A measure can come from a joined table. `/brands/feature-stats` includes brands with zero featured items: their feature count is zero, not one (a left join still produces a row). Use `min_items=2` to return only brands with at least two qualifying features. Adding `min_rank=1` filters item rows **before** counting. The threshold applies **after** grouping and before `limit`, so it cannot split a group.

```rt Inside the catalog
let groups = db.select(BRAND_ID.group_stats(RANK)
    .left_join(FEATURES, BRAND_ID.matches(FEATURE_BRAND)).left_join(ITEMS, FEATURE_ITEM.matches(ID))
    .filter(RANK.ge(1)).having_count_at_least(2).limit(32))?;
```

If you need just one number, use `key.group_value(metric)` instead of `group_stats`. `Aggregate::Rows` counts all joined rows; `Aggregate::Count(column)` counts non-null values. `Aggregate::Min(integer)`, `Max(integer)` and `Sum(integer)` return `None` for an all-null group. `GroupValue<K>` contains `key: Option<K>` and `value: Option<i64>`; counts are always present. Numeric aggregates require safe integer measures and an exact, safe final result. A count does not calculate a sum that it will not use. Try `/brands/feature-stats?metric=count&min_items=1`, or select `min`, `max` or `sum`. The same options work on `/items/stats`.

## Find parents with or without matching children {#exists}

Use a relationship predicate when you need the **parents**, not the child rows. For example, find brands that publish an item named Almanac with a display rank of at least 1:

```rt Inside the catalog
let filters = [NAME.eq("Almanac"), RANK.ge(1)];
let key = BRAND_ID.matches(ITEM_BRAND);
let brands = db.select(Brand::select().filter(Predicate::exists::<Item>(key, &filters))
    .page(Keyset::Id(BRAND_ID, after_id), Order::Asc, 16))?;
```

`exists` tests whether **one child** matches the key and all the child filters. Ten matching children still produce one parent in this model query. `not_exists` selects the complement, including parents with no children. An empty filter slice tests whether there are any children at all. Null keys never equal one another. Test a nullable child attribute explicitly with `column().is_null()` when that is what you mean.

Put the parent key first in `matches`. The keys must have the same type and belong to distinct tables. On a model query each key must be declared by its own model; use only child-model columns inside the child filter. Compose either predicate with ordinary `.filter(...)`, `Predicate::any` or `Predicate::all`. The correlated subquery runs in the same statement as the parent filters and page. Each key comparison counts as one of the 64 leaves, each relationship or group as one nesting level (maximum 16), and child values, cursor and limit share the usual 64 bindings.

Try `/brands/matching-items?name=Almanac&min_rank=1` and `/brands/matching-items?mode=without&name=Almanac`. `mode` defaults to `with`; omit both child filters to test for any published item. Supply `size` (1–64) and the last brand’s `id` as exclusive `after_id` to continue in ascending ID order with the same filters. Unbranded items match no brand.

To require at least three qualifying children, replace `exists` with `Predicate::related_at_least::<Item>(key, &filters, 3)`. Use `related_fewer_than` for the complement, including parents with no matches. The threshold is a positive `u32`; zero is invalid. Hum looks for the Nth matching row in SQL instead of loading all children or returning a count. This does not depend on the application’s result-row limit. Index the correlation keys and selective filters for large sets.

Try `/brands/matching-items?count=3&min_rank=5` or add `mode=without`. The optional `feature_note` filter requires a matching annotation from the item’s own publisher. It correlates both the brand and the item, so a different brand’s note on the same item does not count.

## Page parents with their children {#collections}

`GET /brands/items?size=1` returns one brand **and all its items**, ordered by item ID. A brand without items has `"items":[]`; an exhausted parent page is `[]`. Pass the last `brand.id` as `after_id` to continue. For example, after importing the shipment above, `/brands/items` returns Field Press with Almanac, not the unbranded Loose leaf.

```rt Inside a catalog handler returning Result<_, Response>
let relation = BRANDS.left_join(ITEMS, BRAND_ID.matches(ITEM_BRAND));
let groups = db.select(relation.collection::<Brand, Item>(ID, after_id, size))?;
// Each entry is (Brand, Vec<Item>).
```

The single SQL statement first selects the next `size` parents in ascending ID order, then left-joins their children. The parent join key must be a unique non-null integer; the child foreign key may be nullable. Give each child a non-null integer ID unique within its parent, and index `(foreign_key, child_id)`. Include these columns in the corresponding models. The cursor is exclusive and starts at `None`.

To load only matching items **without removing any brands**, use `collection_where`. Pass predicates on columns declared by the child model. They apply to the join, after the parent page is chosen; an empty slice loads every item. Try both requests after importing the shipment:

```sh
base=http://127.0.0.1:4317
curl "$base/brands/items?name=Almanac&min_rank=1&size=1"  # Field Press with Almanac
curl "$base/brands/items?name=Almanac&min_rank=2&size=1"  # Field Press with []
```

`name` is an exact match; `min_rank` is inclusive. Both must match the **same item**. Keep the filters when following `after_id`, even when the last brand has no matching items.

```rt Inside a catalog handler returning Result<_, Response>
let key = BRAND_ID.matches(ITEM_BRAND);
let relation = BRANDS.left_join(ITEMS, key);
let members = [NAME.eq("Almanac"), RANK.ge(1)];
let groups = db.select(relation.collection_where::<Brand, Item>(ID, &members, None, 16))?;
```

To restrict the **parents** as well, add `.filter(...)` to the collection query. This applies to the parent model **before** the cursor and limit. For instance, `.filter(Predicate::exists::<Item>(key, &[RANK.ge(10)]))` includes only brands with a high-ranked item, independently of which items `members` puts in their lists. Parent and child predicates share the 64-leaf budget; values, cursor and page size share the 64-binding limit. Groups and nested existence checks use the usual 16-level nesting limit.

`size` counts parents, not joined rows (1–256 in the builder, 1–64 on this endpoint). Do not add `order_by`, `page` or `limit` to a collection. If the filtered join exceeds 256 rows or the 65,536-byte SQL reply limit, the request fails rather than returning partial children. Use a smaller parent page; if one parent alone is too large, narrow the child filters or page the children separately.

## Page a many-to-many relation {#through}

A brand can feature items from any publisher, and several brands can feature the same item. The catalog stores each association once in `catalog_features(brand_id,item_id)`. Its composite primary key prevents duplicate links and indexes lookups by brand. Both columns are non-null foreign keys.

```rt Inside the catalog
let links = BRANDS.left_join(FEATURES, BRAND_ID.matches(FEATURE_BRAND));
let groups = db.select(links.through::<Brand, Item>(FEATURE_ITEM, ID, Order::Desc, after_id, size))?;
```

Start with a left join from the parent ID to the link's parent key. Pass the link's **other** column and the child ID to `through`. Declare all three distinct tables and all four integer keys in application code, never from request strings. The parent and child models must include their respective IDs; both must be unique and non-null in their tables. A link table needs no model. A second left join allows Hum to distinguish an empty group from a link pointing at a missing child: the latter fails the request. Duplicate members of a group also fail rather than being silently dropped.

One SQL call selects the parent page, then loads its members. Parents always sort by ascending ID; `Order::Asc` or `Order::Desc` controls only the child IDs within each group. `after_id` is the exclusive **parent** cursor. The same parent-page, row and byte limits as [direct collections](#collections) apply. Two of the 64 projection slots are used to check the link keys, leaving at most 62 fields across both result models. A `.filter(...)` can qualify parents before paging. Do not add another limit, page or order.

Use `through_where` to restrict the members, not the parent page. Its middle model declares both link keys and any other link fields you filter on; it is not fetched as a third result. Each filter slice uses its own model’s columns. Both slices must match the **same association**. Pass `&[]` for either unrestricted side.

```rt Inside the catalog
hum::model! { struct FeatureLink(FEATURES) { brand: i64 => FEATURE_BRAND, item: i64 => FEATURE_ITEM } }
let groups = db.select(links.through_where::<Brand, FeatureLink, Item>(FEATURE_ITEM, ID, Order::Desc,
    &[FEATURE_ITEM.ge(10)], &[NAME.eq("Almanac"), RANK.ge(1)], after_id, size))?;
```

A parent with no links, or only nonmatching members, gets an empty list. Such a parent still counts toward `size` and its ID is a valid cursor. Nonmatching members do not consume SQL result rows. A link that passes the link filters but points to a missing child still fails the request. Parent, link and child filters share the same 64 predicate leaves and 64 bindings (including cursor and page size).

After the sample [shipment](#batches), try featuring Loose leaf, then replacing it with Almanac:

```
base=http://127.0.0.1:4317/brands/featured
curl -i --json '{"brand_id":1,"item_id":4}' "$base"
curl "$base?size=1"
curl -i --json '{"brand_id":1,"item_id":17,"replaces":4}' "$base"
```

Each successful write returns `201`. If either ID is unknown, the link already exists, or the old item is not featured by that brand, the request returns `409` and the feature list is unchanged. A successful replacement removes the old link and its [feature note](#tenant-joins), without changing the publisher of either item.

After the replacement, `GET /brands/featured?min_item_id=10&name=Almanac&min_rank=1&size=1` returns Field Press with Almanac. Raise `min_item_id` to `18` and the same brand returns with `items:[]`. `min_item_id` filters the link’s target ID; `name`, `min_rank` and `publisher_id` filter the referenced item. For example, `publisher_id=1` shows what each brand recommends from Field Press, excluding unbranded items. Use `order=asc` or `order=desc` (default) for child IDs. To continue, keep these settings and send the last `brand.id` as `after_id`.

## Bind values and read rows {#binding}

`db.query(sql, params)` takes `&Database` and a static `SELECT`. It returns `Result<Vec<Json>, Response>`: one object per row, keyed by column name. Give columns in joins distinct aliases. No matches is an empty vector, not an error. `db.execute(sql, params)` takes `&mut Database` and one static `INSERT`, `UPDATE` or `DELETE`; its `u32` result counts directly changed rows. Zero is a valid result: for example, a conditional debit updated no account. The first SQL call starts the request transaction; subsequent calls reuse it.

```rt Inside a write handler returning Result<Response, Response>
let changed = db.execute("UPDATE notes SET body = ? WHERE id = ?",
                         vec![Json::string(text), Json::u32(id)])?;
if changed == 0 { return Err(Response::error(404, "Note not found")); }
Ok(Response::empty(204))
```

Pass one value per anonymous `?` in SQL order. Values can be JSON null, text without NUL, or integer literals between −9,007,199,254,740,991 and 9,007,199,254,740,991 inclusive. For a flag bind `0` or `1`; for exact currency bind integer minor units. Arrays, objects, booleans, fractional and exponent-form numbers are not parameter types. A query can return null, text, safe integers or finite SQLite real numbers; convert blobs or larger integers explicitly in SQL before returning them.

Keep SQL in the application source. Do not format request data into statements. Placeholders represent values, not column names, sort directions or table names. Choose between fixed statements for those. Use plain identifier names: double quotes, brackets and backticks are not accepted. The dialect excludes scripts, comments, temporary schemas, named or numbered parameters, `WITH`, `RETURNING` on writes and transaction control. Single-quoted SQL string literals and one optional trailing semicolon are allowed.

## Reuse a write with text parameters {#typed-writes}

For a repeated write to a `TEXT` column, tell native PostgreSQL that strings are text rather than asking it to infer a type on each call. For example, [On-call](gin.html#cutover) advances an incident only if the client saw its current status and revision:

```rt Inside advance
let changed = db.execute_typed("UPDATE oncall_incidents SET status = ?, revision = revision + 1 WHERE id = ? AND status = ? AND revision = ?",
    vec![Json::string(to), Json::u32(id), Json::string(from), Json::u32(input.revision)])?;
```

`execute_typed` keeps the same row count, validation, transaction and error handling as `execute`. It allows [per-session plan reuse](native.html#postgres) when the bind types are known. A null still requires inference. Use ordinary `execute` if you need the server to infer a different type from a string, for example a date. Hosted drivers and SQLite use their ordinary execution path. No request is retried, and a result of zero still requires an application decision.

In the [alpha.31 TCP comparison](benchmark.html#service-results), changing only insert and update from `execute` to `execute_typed` lowered CRUD p95 in all three pairs. The median paired drop was 10.42%. The unchanged delete also got faster at p95. All three operations compete for the same writer, so measure the whole workload before attributing a change to one call.

## Send several writes together {#pipeline}

Use `execute_batch` when all the inputs are known before the first write. Unlike `insert_many`, it accepts different operations and returns **one affected-row count per statement**, in order. For example, inside the [Dispatch](dispatch-app.html#batch) router:

```rt Inside a write handler returning Result<Response, Response>
let counts = db.execute_batch(&[
    ("UPDATE notes SET status = ? WHERE id = ?", vec![Json::string("resolved"), Json::u32(2)]),
    ("UPDATE notes SET status = ? WHERE id = ?", vec![Json::string("open"), Json::u32(3)]),
])?;
for count in counts { db.expect_one(count, "A note was missing")?; }
Ok(Response::empty(204))
```

PostgreSQL receives one group of bound statements, not a concatenated SQL script. SQLite executes the same group in one worker exchange. A statement error invalidates the entire request, including any earlier writes. A zero count does **not** stop later statements: use `expect_one` to veto the transaction, or ordinary `execute` calls if the next operation depends on the count. Success is not a commit receipt.

Batching reduces exchanges, not the number of commits. Four `execute` calls in the same handler already share a transaction. Native batches [share prepared statements](native.html#postgres) with single writes. In the [alpha.31 mixed workload](benchmark.html#native-batch) with two shared sessions, the median paired changes were 16.22% lower write p95 and 4.12% lower read p95. With three dedicated writers, write p95 fell 3.01% but read p95 rose 2.45%. Measure both latencies on the pool you plan to use.

A group holds 1–16 static `INSERT`, `UPDATE` or `DELETE` statements. Each consumes one of the 128 statements per request and has its own 8,192-byte SQL and 64-binding limits. The entire encoded group must fit in 65,536 bytes. Reads, `RETURNING`, transaction commands and nested batches are not allowed.

## Know the transaction boundary {#transactions}

Register GET handlers with `read`, not `get`. With SQLite, one Rattle worker handles requests in order and the host sets the database to query-only for reads. A separate process owns the SQLite connection so that a slow statement cannot block the HTTP event loop. With PostgreSQL, you can add [parallel readers and writers](postgres.html#pool). A confirmed transaction conflict returns `409` without replaying the request. A worker timeout retires the pool. A durable router can [recover automatically](operations.html#recovery); check for a possible commit before retrying.

Requests that do not reach SQL skip transaction setup entirely. SQLite reuses up to 64 prepared statements per connection, not result rows. All statements from a write handler and its middleware share one transaction. A final status below `400` proposes a commit. An error response, a failed SQL call, or a refused host action rolls the transaction back. An ignored SQL error cannot turn a partial update into a successful response. A failed commit is not acknowledged. A lost connection after commit can still hide a successful write from the caller; check the ledger before retrying.

Use `db.transaction(|tx| ...)` to make a **domain error** veto the request too. The closure receives `&mut Database` and returns `Result<T, Response>`. Return `Err` for an unmet condition, even when the SQL itself succeeded (a conditional delete can change zero rows). For example, the catalog inserts a new feature and, on replacement, requires the old link to be removed:

```rt Inside a write handler returning Result<_, Response>
db.transaction(|tx| {
    tx.insert(FEATURES, vec![FEATURE_BRAND.set(brand), FEATURE_ITEM.set(new_item)])?;
    let removed = tx.delete(FEATURES, vec![FEATURE_BRAND.eq(brand), FEATURE_ITEM.eq(old_item)])?;
    tx.expect_one(removed, "Old feature no longer exists")?;
    Ok(())
})?;
```

`db.expect_one(changed, message)` checks the affected count from a write without another SQL call. Exactly one row succeeds. Zero (missing or stale) or multiple rows veto the **entire request** and return `409` with your message. Put an expected revision or previous value in the write predicate if you need an optimistic concurrency check. Propagate the error to keep the `409`. Even if code ignores the guard **inside** the closure or outside a `transaction` scope and tries to return success, Hum rolls back and returns `500`.

For other domain checks, return `Err` **from** the transaction closure. The framework cannot see ordinary application errors handled inside the closure and converted to `Ok`. An ignored `Err` from the scope still vetoes commit. Success returns the closure’s value, not a commit receipt. The scope sends no `BEGIN` or `COMMIT`; nested scopes share the same request and cannot recover from an inner failure. There are no savepoints or automatic retries.

Each request may run 128 SQL statements, counting each member of a batch separately. A statement fits in 8,192 UTF-8 bytes with at most 64 bindings. Each encoded call and reply fits in 65,536 bytes, and a query returns at most 256 rows; exceeding a bound fails the operation instead of truncating a result. Page large lists with an indexed key and `LIMIT`. These are protocol bounds, not a CPU or memory sandbox for SQL: review expensive joins and expressions before using them. Only SQL on this connection participates in rollback, not files or network calls. In-process `Router::handle()` and other router modes do not provide a live database connection.
