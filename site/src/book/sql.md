# SQL databases

Use a SQL router when your application needs tables, joins or atomic updates across rows. Write single-table operations with typed columns, or use static SQL for more complex statements. Both paths bind values through the same host connection and commit the request before reporting success.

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

For a **new** table, register `Migration::Create`. Definitions produce `BIGINT` or `TEXT`; choose `primary_key()`, `required()` or `optional()` on each column. A primary key is non-null. Supply its value on insert: this schema does not generate IDs. Use a static migration for engine-specific types, composite keys, constraints or indexes.

```rt Inside main, after registering routes
app.run_schema(&[
    Migration::Create("notes-v1", NOTES, NOTES_V1),
    Migration::Sql("notes-body-index", "CREATE INDEX notes_body ON notes(body)"),
])
```

Already deployed a migration list? Put `Migration::History(MIGRATIONS)` first and append steps for **new** changes. Do not regenerate historical SQL, even if it would create the same table. Freeze the definition array and column names used by each published `Create` step. Later changes get their own ID and statement. `run_schema_jobs` accepts the same steps and a job handler; include `Migration::History(JOB_MIGRATIONS)` at its original position.

## Query with typed columns {#queries}

```rt Inside handlers returning Result<_, Response>
let rows = db.select(NOTES.select(FIELDS).filter(ID.gt(after))
    .order_by(ID.column(), Order::Asc).limit(40))?;

// Each write needs &mut Database. Supply an explicit ID on both drivers.
db.insert(NOTES, vec![ID.set(id), BODY.set(body)])?;
let changed = db.update(NOTES, vec![BODY.set(replacement)], vec![ID.eq(id)])?;
let removed = db.delete(NOTES, vec![ID.eq(id)])?;
```

`select` takes `&Database` and returns named JSON rows. Repeated `filter` calls mean `AND`; `order_by` and `limit` each set one option. Writes return the number of changed rows. Both column types support `set` and `eq`. Integer columns also support `lt`, `le`, `gt`, `ge`, and `subtract(n)` as an atomic update assignment. Use `column().clear()` to bind null, and `column().is_null()` or `is_not_null()` to test for null. The database enforces constraints, including non-nullability. For joins, aggregates, or more complex conditions, use `db.query` and `db.execute`.

Names must be unquoted lower-case ASCII identifiers of at most 63 bytes: start with a letter or underscore, then use letters, digits or underscores. Avoid SQL keywords on both engines. The portable builder also excludes system names, `pg_`, `sqlite_` and `regproc` prefixes, and database control words such as `owner`, `schema`, `trigger` and `rule`. Use a name like `owner_id` instead.

The builder rejects foreign columns, duplicate projections or assignments, empty projections and writes without assignments where required. Updates and deletes require at least one predicate; an intentional whole-table operation needs a reviewed static statement. A builder accepts up to 64 columns or predicates per list and the usual per-call limits below. A rejected call fails the request even if the handler ignores its result.

## Bind values and read rows {#binding}

`db.query(sql, params)` takes `&Database` and a static `SELECT`. It returns `Result<Vec<Json>, Response>`: one object per row, keyed by column name. Give columns in joins distinct aliases. No matches is an empty vector, not an error. `db.execute(sql, params)` takes `&mut Database` and one static `INSERT`, `UPDATE` or `DELETE`; its `u32` result counts directly changed rows. Zero is a valid result: for example, a conditional debit updated no account. Neither call opens a transaction by itself.

```rt Inside a write handler returning Result<Response, Response>
let changed = db.execute("UPDATE notes SET body = ? WHERE id = ?",
                         vec![Json::string(text), Json::u32(id)])?;
if changed == 0 { return Err(Response::error(404, "Note not found")); }
Ok(Response::empty(204))
```

Pass one value per anonymous `?` in SQL order. Values can be JSON null, text without NUL, or integer literals between −9,007,199,254,740,991 and 9,007,199,254,740,991 inclusive. For a flag bind `0` or `1`; for exact currency bind integer minor units. Arrays, objects, booleans, fractional and exponent-form numbers are not parameter types. A query can return null, text, safe integers or finite SQLite real numbers; convert blobs or larger integers explicitly in SQL before returning them.

Keep SQL in the application source. Do not format request data into statements. Placeholders represent values, not column names, sort directions or table names. Choose between fixed statements for those. Use plain identifier names: double quotes, brackets and backticks are not accepted. The dialect excludes scripts, comments, temporary schemas, named or numbered parameters, `WITH`, `RETURNING` on writes and transaction control. Single-quoted SQL string literals and one optional trailing semicolon are allowed.

## Know the transaction boundary {#transactions}

Register GET handlers with `read`, not `get`. With SQLite, one Rattle worker handles requests in order and the host sets the database to query-only for reads. A separate process owns the SQLite connection so that a slow statement cannot block the HTTP event loop. With PostgreSQL, you can add [parallel read connections](postgres.html#pool). A worker timeout retires the service; check for a possible commit before retrying.

All statements from a write handler and its middleware share one transaction. A final status below `400` proposes a commit. An error response, a failed SQL call, or a refused host action rolls the transaction back. An ignored SQL error cannot turn a partial update into a successful response. A failed commit is not acknowledged. A lost connection after commit can still hide a successful write from the caller; check the ledger before retrying.

Each request may make 128 SQL calls. A statement fits in 8,192 UTF-8 bytes with at most 64 bindings. Each encoded call and reply fits in 65,536 bytes, and a query returns at most 256 rows; exceeding a bound fails the operation instead of truncating a result. Page large lists with an indexed key and `LIMIT`. These are protocol bounds, not a CPU or memory sandbox for SQL: review expensive joins and expressions before using them. Only SQL on this connection participates in rollback, not files or network calls. In-process `Router::handle()` and other router modes do not provide a live database connection.
