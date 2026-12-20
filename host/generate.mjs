import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createProject } from './new.mjs';

const usage = `Usage: hum generate resource <name> <field>:<type>... [--ci] [--dry-run]
Example: hum generate resource tickets title:text priority:integer active:bool --ci

Create a new directory named <name> under the current directory. Supply 1–12
required fields: text (1–200 trimmed characters), integer (signed 32-bit), or
bool (true/false). Use lowercase ASCII identifiers, at most 40 characters.
Hum supplies id and revision. --ci adds a test workflow; --dry-run writes nothing.`;

// Table and column names are additionally namespaced in SQL. Input cannot become
// raw SQL, a path component other than the destination, or an unquoted literal.
const reserved = new Set(('id revision as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try gen union ' +
  'select from join group order by insert update delete create drop alter table with returning null and or not limit offset default primary references check unique constraint conflict into rollback ' +
  'constructor prototype').split(' '));
function identifier(value, resource) {
  const kind = resource ? 'Resource name' : 'Field name';
  if (!value || value.length > 40 || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value)) {
    throw new Error(`${kind} must start with a lowercase letter and use up to 40 lowercase letters, digits and single separating underscores.`);
  }
  if (reserved.has(value) || /^(?:sqlite_|pg_|hum_)/.test(value) ||
      (resource && /^(?:healthz|readyz|docs|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value))) {
    throw new Error(`${kind} '${value}' is reserved; choose a different name.`);
  }
  return value;
}

function parse([command, name, ...args]) {
  if (command !== 'resource') throw new Error('Expected the resource generator.');
  identifier(name, true);
  const fields = [], names = new Set(), flags = new Set();
  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (arg !== '--ci' && arg !== '--dry-run') throw new Error(`Unknown option '${arg}'.`);
      if (flags.has(arg)) throw new Error(`Duplicate option '${arg}'.`);
      flags.add(arg);
      continue;
    }
    const parts = arg.split(':');
    if (parts.length !== 2) throw new Error(`Expected field:type, got '${arg}'.`);
    const field = identifier(parts[0], false), type = parts[1];
    if (!['text', 'integer', 'bool'].includes(type)) throw new Error(`Unknown field type '${type}'. Use text, integer or bool.`);
    if (names.has(field)) throw new Error(`Duplicate field '${field}'.`);
    names.add(field);
    fields.push({name:field, type, sql:`field_${field}`, col:`COL_${field.toUpperCase()}`});
  }
  if (fields.length < 1 || fields.length > 12) throw new Error('Supply between 1 and 12 field definitions.');
  // A page fetches one lookahead row. Bound the worst encoded row (including
  // a six-byte JSON escape per text character) below the 64 KiB SQL reply.
  const bytes = fields.reduce((n, f) => n + Math.max(3, f.name.length) + 6 + (f.type === 'text' ? 1200 : 16), 64);
  return {name, fields, table:`resource_${name}`, sequence:`sequence_${name}`, ci:flags.has('--ci'),
    dryRun:flags.has('--dry-run'), pageSize:Math.min(64, Math.floor(60000 / bytes) - 1)};
}

function schema({table, fields}) {
  const columns = fields.map(({sql, type}) => {
    const check = type === 'text' ? `length(${sql}) BETWEEN 1 AND 200` : type === 'bool' ? `${sql} IN (0,1)` :
      `${sql} BETWEEN -2147483648 AND 2147483647 AND ${sql} = CAST(${sql} AS INTEGER)`;
    return `    ${sql} ${type === 'text' ? 'TEXT' : 'INTEGER'} NOT NULL CHECK (${check})`;
  });
  return `CREATE TABLE ${table} (\n    id INTEGER PRIMARY KEY NOT NULL CHECK (id BETWEEN 1 AND 2147483647),\n    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647 AND revision = CAST(revision AS INTEGER)),\n${columns.join(',\n')}\n)\n`;
}

function application({name, fields, table, sequence, pageSize}) {
  const lines = fn => fields.map(fn).join('\n');
  const hasText = fields.some(f => f.type === 'text');
  const fieldNames = fields.map(f => JSON.stringify(f.name)).join(', ');
  return `//! Revision-checked ${name} API. The host commits one transaction per successful write request.
#![dialect(Rust)]

use hum::{ApiMethod, ApiOperation, ApiSchema, Bind, Database, Fields, HttpResult, Invalid, Json, Native, Response, Router, typed};
use hum::query::{Integer, Keyset, Model, Order, Table${hasText ? ', Text' : ''}};

const MAX: u32 = 2147483647;
const MAX_PAGE: u32 = ${pageSize};
const MIGRATIONS: &[(&str, &str)] = &[
    ("create-resource", include_str!("schema.sql")),
    ("create-sequence", "CREATE TABLE ${sequence}(slot INTEGER PRIMARY KEY CHECK(slot = 1), last_id INTEGER NOT NULL CHECK(last_id BETWEEN 0 AND 2147483647))"),
    ("seed-sequence", "INSERT INTO ${sequence}(slot,last_id) VALUES (1,0)"),
];

const ROWS: Table = Table::new("${table}");
const ID: Integer = ROWS.integer("id");
const REVISION: Integer = ROWS.integer("revision");
${lines(f => `const ${f.col}: ${f.type === 'text' ? 'Text' : 'Integer'} = ROWS.${f.type === 'text' ? 'text' : 'integer'}("${f.sql}");`)}

hum::model! { struct Record(ROWS) {
    id: i64 => ID,
    revision: i64 => REVISION,
${lines(f => `    ${f.name}: ${f.type === 'text' ? 'String' : 'i64'} => ${f.col},`)}
} }

impl Record {
    fn json(self) -> Json {
        Json::object(vec![
            ("id", Json::i64(self.id)), ("revision", Json::i64(self.revision)),
${lines(f => `            ("${f.name}", ${f.type === 'text' ? `Json::String(self.${f.name})` : f.type === 'bool' ? `Json::Bool(self.${f.name} == 1)` : `Json::i64(self.${f.name})`}),`)}
        ])
    }
}

struct Draft {
${lines(f => `    ${f.name}: ${f.type === 'text' ? 'String' : f.type === 'bool' ? 'bool' : 'i64'},`)}
}
impl Draft {
    fn read(f: &Fields<'_>) -> Result<Self, Invalid> {
        Ok(Self {
${lines(f => `            ${f.name}: ${f.type === 'text' ? `f.text("${f.name}", 200)?.to_string()` : f.type === 'bool' ? `f.boolean("${f.name}")?` : `f.i64("${f.name}", -2147483648, 2147483647)?`},`)}
        })
    }

    fn record(self, id: i64, revision: i64) -> Record {
        Record { id, revision,
${lines(f => `            ${f.name}: ${f.type === 'bool' ? `if self.${f.name} { 1 } else { 0 }` : `self.${f.name}`},`)}
        }
    }
}
impl<'a> Bind<'a> for Draft {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${fieldNames}])?;
        Draft::read(&f)
    }
}
struct Edit { draft: Draft, revision: u32 }
impl<'a> Bind<'a> for Edit {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${fieldNames}, "revision"])?;
        Ok(Self { draft: Draft::read(&f)?, revision: f.u32("revision", 1, MAX)? })
    }
}
struct Version(u32);
impl<'a> Bind<'a> for Version {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&["revision"])?;
        Ok(Self(f.u32("revision", 1, MAX)?))
    }
}
struct Key(i64);
impl<'a> Bind<'a> for Key {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> { Ok(Self(i64::from(f.u32("id", 1, MAX)?))) }
}
struct Page { after: Option<i64>, size: u32 }
impl<'a> Bind<'a> for Page {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&["after", "size"])?;
        Ok(Self {
            after: if f.has("after") { Some(i64::from(f.u32("after", 1, MAX)?)) } else { None },
            size: if f.has("size") { f.u32("size", 1, MAX_PAGE)? } else { MAX_PAGE.min(20) },
        })
    }
}

fn list(db: &Database, page: Page) -> HttpResult {
    let mut rows = db.select(Record::select().page(Keyset::Id(ID, page.after), Order::Asc, page.size + 1))?;
    let next = if rows.len() > page.size as usize {
        rows.pop();
        Json::i64(rows[page.size as usize - 1].id)
    } else { Json::Null };
    let items = rows.into_iter().map(Record::json).collect();
    Ok(Response::json(200, Json::object(vec![("items", Json::Array(items)), ("next_after", next)])))
}

fn missing() -> Response { Response::error(404, "Record not found") }
fn read(db: &Database, key: Key) -> HttpResult {
    let row = db.select(Record::select().filter(ID.eq(key.0)))?.pop().ok_or_else(missing)?;
    Ok(Response::json(200, row.json()))
}

fn create(db: &mut Database, draft: Draft) -> HttpResult {
    // Allocate and insert in the same write transaction. Deleted IDs are never reused.
    if db.execute("UPDATE ${sequence} SET last_id = last_id + 1 WHERE slot = 1 AND last_id < 2147483647", vec![])? != 1 {
        return Err(Response::error(409, "No IDs remain"));
    }
    let allocated = db.query("SELECT last_id FROM ${sequence} WHERE slot = 1", vec![])?;
    let id = allocated.first().and_then(|r| r.get("last_id")).and_then(Json::as_i64)
        .ok_or_else(|| Response::error(500, "Invalid ID sequence"))?;
    let row = draft.record(id, 1);
    db.insert_model(&row)?;
    Ok(Response::json(201, row.json()))
}

fn precondition_failed(db: &Database, id: i64) -> HttpResult {
    if db.select(ROWS.select(&[ID.column()]).filter(ID.eq(id)))?.is_empty() { Err(missing()) }
    else { Err(Response::error(409, "Revision has changed or is exhausted")) }
}

fn replace(db: &mut Database, key: Key, edit: Edit) -> HttpResult {
    if edit.revision == MAX { return precondition_failed(db, key.0); }
    let expected = i64::from(edit.revision);
    let row = edit.draft.record(key.0, expected + 1);
    let count = db.update(ROWS, vec![
        REVISION.set(row.revision),
${lines(f => `        ${f.col}.set(${f.type === 'text' ? '&' : ''}row.${f.name}),`)}
    ], vec![ID.eq(key.0), REVISION.eq(expected)])?;
    if count != 1 { return precondition_failed(db, key.0); }
    Ok(Response::json(200, row.json()))
}

fn remove(db: &mut Database, key: Key, version: Version) -> HttpResult {
    let count = db.delete(ROWS, vec![ID.eq(key.0), REVISION.eq(i64::from(version.0))])?;
    if count != 1 { return precondition_failed(db, key.0); }
    Ok(Response::empty(204))
}

fn main() -> std::io::Result<()> {
    let mut app = Router::new(Database::new());
    app.read("/", |_, _| Response::text(200, "GET /${name} to list records. POST a JSON object there to create one.\\n"));
    app.read("/${name}", typed!(list; query));
    app.post("/${name}", typed!(create; json));
    app.read("/${name}/:id", typed!(read; path));
    app.put("/${name}/:id", typed!(replace; path, json));
    app.delete("/${name}/:id", typed!(remove; path, json));
    app.openapi("${name} API", "1.0", operations());
    match Native::from_args()? {
        Some(native) => native.stylesheet(include_str!("app.css")).serve_postgres(app, "hum", "hum", MIGRATIONS),
        None => app.run_sql(MIGRATIONS),
    }
}

fn operations() -> Vec<ApiOperation> {
    use ApiMethod::*;
    let positive = ApiSchema::Integer(1, 2147483647);
    let item = |method, summary| ApiOperation::new(method, "/${name}/:id", summary)
        .path("id", positive.clone(), "Positive decimal ID, without leading zeros.");
    let draft = vec![
${lines(f => `        ("${f.name}", ApiSchema::${f.type === 'text' ? 'String' : f.type === 'bool' ? 'Boolean' : 'Integer(-2147483648, 2147483647)'}, true),`)}
    ];
    let mut edit = draft.clone();
    edit.push(("revision", positive.clone(), true));
    let mut record = edit.clone();
    record.push(("id", positive.clone(), true));
    let record = ApiSchema::object(record);
    let page = ApiSchema::object(vec![("items", ApiSchema::array(record.clone()), true),
        ("next_after", ApiSchema::nullable(positive.clone()), true)]);
    vec![
        ApiOperation::new(Get, "/", "Service overview").response(200, "Collection URL and usage in plain text"),
        ApiOperation::new(Get, "/${name}", "List records by ascending ID")
            .query("size", ApiSchema::Integer(1, ${pageSize}), false, "Page size: 1 to ${pageSize}.")
            .query("after", positive.clone(), false, "Resume after the previous page's next_after ID.")
            .json_response(200, page, "Items and a nullable next_after cursor").response(400, "Invalid page"),
        ApiOperation::new(Post, "/${name}", "Create a record")
            .json_body(ApiSchema::object(draft), "All fields are required.${hasText ? ' Text must have 1 to 200 characters after trimming.' : ''}")
            .json_response(201, record.clone(), "Created record with ID and revision").response(415, "Expected JSON").response(422, "Invalid fields"),
        item(Get, "Read one record").json_response(200, record.clone(), "Current record").response(404, "Not found"),
        item(Put, "Replace all fields; include the current revision in the JSON object")
            .json_body(ApiSchema::object(edit), "Send all fields and the revision you read.")
            .json_response(200, record, "Updated record").response(404, "Not found").response(409, "Revision conflict").response(422, "Invalid fields"),
        item(Delete, "Delete at the current revision")
            .json_body(ApiSchema::object(vec![("revision", positive.clone(), true)]), "Current revision of this record.")
            .response(204, "Deleted").response(404, "Not found").response(409, "Revision conflict"),
    ]
}
`;
}

function httpTests({name, fields, pageSize}) {
  const sample = (f, i, edited) => f.type === 'text' ? (edited ? `Updated ${f.name}` : `Editor's ${f.name}: café?`) :
    f.type === 'bool' ? Boolean((i + Number(edited)) % 2) : edited ? i + 100 : -i - 1;
  const body = edited => JSON.stringify(Object.fromEntries(fields.map((f, i) => [f.name, sample(f, i, edited)])));
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

const collection = '/${name}';
const draft = ${body(false)};
const edited = ${body(true)};

test('edits and deletes require the current revision; deleted IDs are not reused', async t => {
  const {request, json} = await testClient(t);
  const created = await json('POST', collection, draft);
  assert.equal(created.status, 201);
  const record = await created.json();
  assert.ok(Number.isSafeInteger(record.id) && record.id > 0);
  assert.deepEqual(record, {...draft, id:record.id, revision:1});
  const path = collection + '/' + record.id;
  const update = value => json('PUT', path, {...value, revision:1});
  const writes = await Promise.all([update(edited), update(draft)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const saved = {id:record.id, revision:2, ...(writes[0].ok ? edited : draft)};
  assert.deepEqual(await writes.find(r => r.ok).json(), saved);
  assert.deepEqual(await (await request(path)).json(), saved);
  assert.equal((await json('DELETE', path, {revision:1})).status, 409);
  assert.equal((await json('DELETE', path, {revision:2})).status, 204);
  assert.equal((await request(path)).status, 404);
  const successor = await json('POST', collection, draft);
  assert.equal(successor.status, 201);
  assert.ok((await successor.json()).id > record.id);
  assert.equal((await update(edited)).status, 404);
  assert.equal((await json('PUT', path, {...edited, revision:2147483647})).status, 404);
});

test('keyset pages resume after the last delivered ID', async t => {
  const {request, json} = await testClient(t);
  const spec = await (await request('/openapi.json')).json();
  assert.deepEqual(Object.keys(spec.paths[collection]).sort(), ['get', 'post']);
  assert.deepEqual(Object.keys(spec.paths[collection + '/{id}']).sort(), ['delete', 'get', 'put']);
  const schema = body => body.content['application/json'].schema;
  const create = schema(spec.paths[collection].post.requestBody);
  assert.deepEqual(create.required.sort(), Object.keys(draft).sort());
  for (const [name, value] of Object.entries(draft)) {
    const field = create.properties[name];
    if (typeof value === 'number') assert.deepEqual(field, {type:'integer', minimum:-2147483648, maximum:2147483647});
    else assert.equal(field.type, typeof value);
  }
  const edit = schema(spec.paths[collection + '/{id}'].put.requestBody);
  assert.equal(edit.properties.revision.minimum, 1);
  assert.ok(edit.required.includes('revision'));
  const page = schema(spec.paths[collection].get.responses[200]);
  assert.deepEqual(page.properties.next_after.anyOf.map(f => f.type), ['integer','null']);
  assert.deepEqual(page.properties.items.items, schema(spec.paths[collection].post.responses[201]));
  const records = [];
  for (const body of [draft, edited]) {
    const result = await json('POST', collection, body);
    assert.equal(result.status, 201);
    records.push(await result.json());
  }
  const first = await (await request(collection + '?size=1')).json();
  assert.deepEqual(first, {items:[records[0]], next_after:records[0].id});
  const second = await (await request(collection + '?size=1&after=' + first.next_after)).json();
  assert.deepEqual(second, {items:[records[1]], next_after:null});
  assert.deepEqual(await (await request(collection + '?after=' + records[1].id)).json(), {items:[], next_after:null});
  for (const query of ['?after=01', '?size=0', '?size=${pageSize + 1}', '?size=1&size=2', '?unknown=1']) {
    assert.equal((await request(collection + query)).status, 400, query);
  }
});

test('invalid JSON fields cannot create a row or be supplied from a query string', async t => {
  const {json, form, request} = await testClient(t);
  assert.equal((await form(collection, draft)).status, 415);
  assert.equal((await json('POST', collection, {...draft, id:2})).status, 422);
  for (const [key, value] of Object.entries(draft)) {
    const incomplete = {...draft};
    delete incomplete[key];
    assert.equal((await json('POST', collection + '?' + key + '=1', incomplete)).status, 422);
    const invalid = typeof value === 'string' ? 'x'.repeat(201) : typeof value === 'number' ? 2147483648 : 'true';
    const reply = await json('POST', collection, {...draft, [key]:invalid});
    assert.equal(reply.status, 422);
    assert.equal((await reply.json()).field, key);
  }
  assert.equal((await request(collection + '/01')).status, 400);
  assert.deepEqual(await (await request(collection)).json(), {items:[], next_after:null});
});
`;
}

const build = `load("@rattle//bazel:rules.bzl", "rattle_binary")

rattle_binary(
    name = "app",
    const_eval = True,
    deps = ["//lib/hum", "@rattle//library/std"],
)
`;

function run(args) {
  if ((args.length === 1 && ['-h','--help'].includes(args[0])) || (args.length === 2 && args[0] === 'resource' && args[1] === '--help')) {
    console.log(usage);
    return;
  }
  const spec = parse(args), dest = resolve(spec.name);
  if (lstatSync(dest, {throwIfNoEntry:false})) throw new Error(`Destination already exists: ${dest}`);
  if (spec.dryRun) {
    console.log(`Would create ${dest}.\nGET, POST /${spec.name}; GET, PUT, DELETE /${spec.name}/:id\nFields: ${spec.fields.map(f => `${f.name}:${f.type}`).join(', ')}\nPage size: 1–${spec.pageSize}\napp/BUILD.bazel\napp/app.css\napp/src/main.rt\napp/src/schema.sql\ntests/resource.test.mjs${spec.ci ? '\n.github/workflows/hum.yml' : ''}`);
    return;
  }
  // The server starter supplies the reference stylesheet and its native include link.
  createProject(dest, 'server', spec.ci, project => {
    writeFileSync(join(project, 'app/BUILD.bazel'), build);
    writeFileSync(join(project, 'app/src/main.rt'), application(spec));
    writeFileSync(join(project, 'app/src/schema.sql'), schema(spec), {flag:'wx'});
    writeFileSync(join(project, 'tests/resource.test.mjs'), httpTests(spec), {flag:'wx'});
    unlinkSync(join(project, 'tests/board.test.mjs'));
  });
  console.log(`Created ${dest}\nRun: cd ${spec.name} && ./hum doctor && ./hum test\nStart with ./hum watch, then GET http://127.0.0.1:4317/${spec.name}. SQLite needs Node 24.16+ LTS or 26.1+.`);
}

try { run(process.argv.slice(2)); }
catch (error) {
  console.error(error.code === 'EEXIST' ? 'Destination already exists.' : error.message);
  if (!error.code) console.error(usage);
  process.exitCode = 1;
}
