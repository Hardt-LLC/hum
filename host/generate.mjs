import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createProject } from './new.mjs';

const usage = `Usage: hum generate resource <name> <field>:<type>... [--ci] [--dry-run]
       hum generate models <name> <schema.json> [--ci] [--dry-run]
Example: hum generate resource tickets title:text priority:integer active:bool --ci
Example schema: {"models":[{"name":"projects","fields":["title:text"]},{"name":"tasks","fields":["project_id:ref:projects","done:bool"]}]}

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
  if (typeof value !== 'string' || value.length > 40 || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value)) {
    throw new Error(`${kind} must start with a lowercase letter and use up to 40 lowercase letters, digits and single separating underscores.`);
  }
  if (reserved.has(value) || /^(?:sqlite_|pg_|hum_)/.test(value) ||
      (resource && /^(?:healthz|readyz|docs|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value))) {
    throw new Error(`${kind} '${value}' is reserved; choose a different name.`);
  }
  return value;
}

function model(name, declarations, previous) {
  identifier(name, true);
  if (!Array.isArray(declarations) || declarations.length < 1 || declarations.length > 12) throw new Error('Supply between 1 and 12 field definitions per model.');
  const names = new Set();
  const fields = declarations.map(declaration => {
    if (typeof declaration !== 'string') throw new Error('Expected field:type.');
    const [key, type, target, ...extra] = declaration.split(':');
    const field = identifier(key, false);
    if (names.has(field)) throw new Error(`Duplicate field '${field}'.`);
    names.add(field);
    let parent;
    if (previous && type === 'ref') {
      if (extra.length || !previous.has(target)) throw new Error(`Reference '${field}' must name a previously declared model.`);
      if (['size','after'].includes(field)) throw new Error(`Reference field '${field}' is reserved for pagination.`);
      parent = previous.get(target);
    } else {
      if (!type || target !== undefined) throw new Error(`Expected field:type, got '${declaration}'.`);
      if (!['text', 'integer', 'bool'].includes(type)) throw new Error(`Unknown field type '${type}'. Use text, integer or bool${previous ? ', or ref:parent' : ''}.`);
    }
    return {name:field, type, parent, sql:`field_${field}`, col:`COL_${field.toUpperCase()}`};
  });
  // A page fetches one lookahead row. Bound the worst encoded row (including
  // a six-byte JSON escape per text character) below the 64 KiB SQL reply.
  const bytes = fields.reduce((n, f) => n + Math.max(3, f.name.length) + 6 + (f.type === 'text' ? 1200 : 16), 64);
  return {name, fields, table:`resource_${name}`, sequence:`sequence_${name}`, module:`model_${name}`,
    pageSize:Math.min(64, Math.floor(60000 / bytes) - 1), refs:fields.filter(f => f.parent)};
}

function declarationText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32768) throw new Error('Expected a regular JSON schema file of at most 32 KiB.');
    const buf = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw new Error('Schema file changed while reading it.');
    return new TextDecoder('utf-8', {fatal:true}).decode(buf.subarray(0, used));
  } finally { closeSync(fd); }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function readModels(path) {
  const text = declarationText(path), doc = JSON.parse(text);
  // JSON.parse accepts duplicate keys, hiding the first declaration. Scan the
  // already validated tokens so an escaped spelling cannot shadow another key.
  const objects = [];
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0,-1)), keys = objects.at(-1);
      if (keys.has(key)) throw new Error('Duplicate property in model declaration.');
      keys.add(key);
    }
  }
  if (!exactKeys(doc, ['models']) || !Array.isArray(doc.models) || doc.models.length < 1 || doc.models.length > 8) {
    throw new Error('Expected an object containing only models, an array of 1 to 8 model declarations.');
  }
  const previous = new Map();
  return doc.models.map(entry => {
    if (!exactKeys(entry, ['name','fields'])) throw new Error('Every model must have only name and fields.');
    if (previous.has(entry.name)) throw new Error(`Duplicate model '${entry.name}'.`);
    const spec = model(entry.name, entry.fields, previous);
    previous.set(spec.name, spec);
    return spec;
  });
}

function parse([command, name, ...args]) {
  if (!['resource','models'].includes(command)) throw new Error('Expected the resource or models generator.');
  identifier(name, true);
  const values = [], flags = new Set();
  for (const arg of args) {
    if (!arg.startsWith('-')) { values.push(arg); continue; }
    if (arg !== '--ci' && arg !== '--dry-run') throw new Error(`Unknown option '${arg}'.`);
    if (flags.has(arg)) throw new Error(`Duplicate option '${arg}'.`);
    flags.add(arg);
  }
  if (command === 'models' && values.length !== 1) throw new Error('Supply exactly one schema.json path.');
  return {name, command, models:command === 'models' ? readModels(values[0]) : [model(name, values)],
    ci:flags.has('--ci'), dryRun:flags.has('--dry-run')};
}

function schema({name, table, fields}, multi) {
  const columns = fields.map(({sql, type, parent}) => {
    // SQLite TEXT affinity leaves BLOBs untouched. A length check alone would
    // admit a value the typed JSON row reader cannot represent.
    const check = type === 'text' ? `length(${sql}) BETWEEN 1 AND 200 AND ${sql} = CAST(${sql} AS TEXT)` : type === 'bool' ? `${sql} IN (0,1)` :
      `${sql} BETWEEN ${parent ? 1 : -2147483648} AND 2147483647 AND ${sql} = CAST(${sql} AS INTEGER)`;
    return `    ${sql} ${type === 'text' ? 'TEXT' : 'INTEGER'} NOT NULL CHECK (${check})${parent ? ` REFERENCES ${parent.table}(id) ON DELETE RESTRICT` : ''}`;
  });
  // PostgreSQL also creates a relation for each primary key. Keep its name
  // outside the table namespace, including when a model is named foo_pkey.
  return `CREATE TABLE ${table} (\n    id INTEGER ${multi ? `CONSTRAINT pk_row_${name} ` : ''}PRIMARY KEY NOT NULL CHECK (id BETWEEN 1 AND 2147483647),\n    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647 AND revision = CAST(revision AS INTEGER)),\n${columns.join(',\n')}\n)\n`;
}

function migrations({command, models}) {
  const steps = [], multi = command === 'models';
  for (const model of models) {
    const {name, table, sequence, refs} = model;
    function add(label, sql) {
      const id = multi ? `${label}-${name}` : label;
      const file = multi ? `migrations/${String(steps.length + 1).padStart(3,'0')}-${id}.sql` :
        label === 'create-resource' ? 'schema.sql' : undefined;
      steps.push({id, file, sql});
    }
    add('create-resource', schema(model, multi));
    add('create-sequence', `CREATE TABLE ${sequence}(slot INTEGER ${multi ? `CONSTRAINT pk_seq_${name} ` : ''}PRIMARY KEY CHECK(slot = 1), last_id INTEGER NOT NULL CHECK(last_id BETWEEN 0 AND 2147483647))`);
    add('seed-sequence', `INSERT INTO ${sequence}(slot,last_id) VALUES (1,0)`);
    refs.forEach((field, i) => add(`index-${i+1}`, `CREATE INDEX idx_${name}_${i+1} ON ${table}(${field.sql},id)`));
  }
  return steps;
}

function application({name, command, models}, steps) {
  const multi = command === 'models';
  const hasText = models.some(m => m.fields.some(f => f.type === 'text'));
  return `//! Revision-checked ${name} API. Each successful write request commits one database transaction.
#![dialect(Rust)]

use hum::{ApiMethod, ApiOperation, ApiSchema, Bind, Database, Fields, HttpResult, Invalid, Json, Native, Response, Router, typed};
use hum::query::{Integer, Keyset, Model, Order, Table${hasText ? ', Text' : ''}};
${multi ? '\n' + models.map(m => `mod ${m.module};`).join('\n') + '\n' : ''}
const MAX: u32 = 2147483647;
const MIGRATIONS: &[(&str, &str)] = &[
${steps.map(s => `    ("${s.id}", ${s.file ? `include_str!("${s.file}")` : JSON.stringify(s.sql)}),`).join('\n')}
];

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

fn missing() -> Response { Response::error(404, "Record not found") }
fn exists(db: &Database, table: Table, column: Integer, value: i64) -> Result<bool, Response> {
    Ok(!db.select(table.select(&[column.column()]).filter(column.eq(value)).limit(1))?.is_empty())
}
${multi ? '' : '\n' + modelSource(models[0], models, false)}
fn main() -> std::io::Result<()> {
    let mut app = Router::new(Database::new());
    app.read("/", |_, _| Response::text(200, "Collections: ${models.map(m => `/${m.name}`).join(', ')}. See /docs for the API reference.\\n"));
    let mut ops = vec![ApiOperation::new(ApiMethod::Get, "/", "Service overview").response(200, "Collection URLs in plain text")];
${models.map(m => `    ${multi ? m.module+'::' : ''}register(&mut app, &mut ops);`).join('\n')}
    app.openapi("${name} API", "1.0", ops);
    match Native::from_args()? {
        Some(native) => native.stylesheet(include_str!("app.css")).serve_postgres(app, "hum", "hum", MIGRATIONS),
        None => app.run_sql(MIGRATIONS),
    }
}
`;
}

function modelSource({name, fields, table, sequence, refs, pageSize}, models, multi) {
  const children = models.flatMap(m => m.refs.filter(f => f.parent.name === name).map(f => [m, f]));
  const vis = multi ? 'pub(super) ' : '';
  const lines = fn => fields.map(fn).join('\n');
  const hasText = fields.some(f => f.type === 'text');
  const fieldNames = fields.map(f => JSON.stringify(f.name)).join(', ');
  return `${multi ? `//! /${name} records, input validation, persistence and API contract.\nuse super::*;\n\n` : ''}const MAX_PAGE: u32 = ${pageSize};
${vis}const ROWS: Table = Table::new("${table}");
${vis}const ID: Integer = ROWS.integer("id");
const REVISION: Integer = ROWS.integer("revision");
${lines(f => `${f.parent ? vis : ''}const ${f.col}: ${f.type === 'text' ? 'Text' : 'Integer'} = ROWS.${f.type === 'text' ? 'text' : 'integer'}("${f.sql}");`)}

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
${lines(f => `            ${f.name}: ${f.type === 'text' ? `f.text("${f.name}", 200)?.to_string()` : f.type === 'bool' ? `f.boolean("${f.name}")?` : `f.i64("${f.name}", ${f.parent ? 1 : -2147483648}, 2147483647)?`},`)}
        })
    }

${refs.length ? `    fn check_parents(&self, db: &Database) -> Result<(), Response> {
${refs.map(f => `        if !exists(db, super::${f.parent.module}::ROWS, super::${f.parent.module}::ID, self.${f.name})? {
            return Err(Response::error(409, "No ${f.parent.name} record for ${f.name}"));
        }`).join('\n')}
        Ok(())
    }
` : ''}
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
struct Page { after: Option<i64>, size: u32${refs.map(f => `, ${f.name}: Option<i64>`).join('')} }
impl<'a> Bind<'a> for Page {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&["after", "size"${refs.map(f => `, "${f.name}"`).join('')}])?;
        Ok(Self {
            after: if f.has("after") { Some(i64::from(f.u32("after", 1, MAX)?)) } else { None },
${refs.map(f => `            ${f.name}: if f.has("${f.name}") { Some(f.i64("${f.name}", 1, 2147483647)?) } else { None },\n`).join('')}\
            size: if f.has("size") { f.u32("size", 1, MAX_PAGE)? } else { MAX_PAGE.min(20) },
        })
    }
}

fn list(db: &Database, page: Page) -> HttpResult {
    let ${refs.length ? 'mut ' : ''}query = Record::select();
${refs.map(f => `    if let Some(id) = page.${f.name} { query = query.filter(${f.col}.eq(id)); }\n`).join('')}    let mut rows = db.select(query.page(Keyset::Id(ID, page.after), Order::Asc, page.size + 1))?;
    let next = if rows.len() > page.size as usize {
        rows.pop();
        Json::i64(rows[page.size as usize - 1].id)
    } else { Json::Null };
    let items = rows.into_iter().map(Record::json).collect();
    Ok(Response::json(200, Json::object(vec![("items", Json::Array(items)), ("next_after", next)])))
}

fn read(db: &Database, key: Key) -> HttpResult {
    let row = db.select(Record::select().filter(ID.eq(key.0)))?.pop().ok_or_else(missing)?;
    Ok(Response::json(200, row.json()))
}

fn create(db: &mut Database, draft: Draft) -> HttpResult {
${refs.length ? '    draft.check_parents(db)?;\n' : ''}\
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
    if !exists(db, ROWS, ID, id)? { Err(missing()) }
    else { Err(Response::error(409, "Revision has changed or is exhausted")) }
}

fn replace(db: &mut Database, key: Key, edit: Edit) -> HttpResult {
    if edit.revision == MAX { return precondition_failed(db, key.0); }
${refs.length ? '    edit.draft.check_parents(db)?;\n' : ''}\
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
${children.map(([m, f]) => `    if exists(db, super::${m.module}::ROWS, super::${m.module}::${f.col}, key.0)? {
        return Err(Response::error(409, "Record is referenced by ${m.name}.${f.name}"));
    }\n`).join('')}\
    let count = db.delete(ROWS, vec![ID.eq(key.0), REVISION.eq(i64::from(version.0))])?;
    if count != 1 { return precondition_failed(db, key.0); }
    Ok(Response::empty(204))
}

${vis}fn register(app: &mut Router<Database>, ops: &mut Vec<ApiOperation>) {
    app.read("/${name}", typed!(list; query));
    app.post("/${name}", typed!(create; json));
    app.read("/${name}/:id", typed!(read; path));
    app.put("/${name}/:id", typed!(replace; path, json));
    app.delete("/${name}/:id", typed!(remove; path, json));
    use ApiMethod::*;
    let positive = ApiSchema::Integer(1, 2147483647);
    let item = |method, summary| ApiOperation::new(method, "/${name}/:id", summary)
        .path("id", positive.clone(), "Positive decimal ID, without leading zeros.");
    let draft = vec![
${lines(f => `        ("${f.name}", ApiSchema::${f.type === 'text' ? 'String' : f.type === 'bool' ? 'Boolean' : `Integer(${f.parent ? 1 : -2147483648}, 2147483647)`}, true),`)}
    ];
    let mut edit = draft.clone();
    edit.push(("revision", positive.clone(), true));
    let mut record = edit.clone();
    record.push(("id", positive.clone(), true));
    let record = ApiSchema::object(record);
    let page = ApiSchema::object(vec![("items", ApiSchema::array(record.clone()), true),
        ("next_after", ApiSchema::nullable(positive.clone()), true)]);
    ops.extend(vec![
        ApiOperation::new(Get, "/${name}", "List records by ascending ID")
            .query("size", ApiSchema::Integer(1, ${pageSize}), false, "Page size: 1 to ${pageSize}.")
            .query("after", positive.clone(), false, "Resume after the previous page's next_after ID.")
${refs.map(f => `            .query("${f.name}", positive.clone(), false, "Filter by ID in /${f.parent.name}.")\n`).join('')}\
            .json_response(200, page, "Items and a nullable next_after cursor").response(400, "Invalid page"),
        ApiOperation::new(Post, "/${name}", "Create a record")
            .json_body(ApiSchema::object(draft), "All fields are required.${hasText ? ' Text must have 1 to 200 characters after trimming.' : ''}")
            .json_response(201, record.clone(), "Created record with ID and revision").response(409, "${refs.length ? 'Missing referenced record or no IDs remain' : 'No IDs remain'}").response(415, "Expected JSON").response(422, "Invalid fields"),
        item(Get, "Read one record").json_response(200, record.clone(), "Current record").response(404, "Not found"),
        item(Put, "Replace all fields; include the current revision in the JSON object")
            .json_body(ApiSchema::object(edit), "Send all fields and the revision you read.")
            .json_response(200, record, "Updated record").response(404, "Not found").response(409, "Revision conflict${refs.length ? ' or missing referenced record' : ''}").response(422, "Invalid fields"),
        item(Delete, "Delete at the current revision")
            .json_body(ApiSchema::object(vec![("revision", positive.clone(), true)]), "Current revision of this record.")
            .response(204, "Deleted").response(404, "Not found").response(409, "Revision conflict${children.length ? ' or record is referenced' : ''}"),
    ]);
}
`;
}

function sample(fields, edited) {
  return Object.fromEntries(fields.filter(f => !f.parent).map((f, i) => [f.name, f.type === 'text' ?
    (edited ? `Updated ${f.name}` : `Editor's ${f.name}: café?`) : f.type === 'bool' ? Boolean((i + Number(edited)) % 2) : edited ? i + 100 : -i - 1]));
}

function httpTests({name, fields, pageSize}) {
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

const collection = '/${name}';
const draft = ${JSON.stringify(sample(fields, false))};
const edited = ${JSON.stringify(sample(fields, true))};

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

function modelTests(models) {
  const fixtures = models.map(({name, fields, refs}) => ({name, drafts:[sample(fields, false),sample(fields, true)],
    parents:Object.fromEntries(refs.map(f => [f.name,f.parent.name]))}));
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

// Two independent families let a filtered list prove it excluded another parent's rows.
const models = ${JSON.stringify(fixtures, null, 2)};

test('SQLite: create, filter, reparent and delete records', t => exercise(t));
if (process.env.HUM_TEST_MODELS) test('PostgreSQL: create, filter, reparent and delete records', async t => {
  const database = process.env.HUM_TEST_MODELS;
  assert.ok(/^postgres(?:ql)?:\\/\\//i.test(database), 'HUM_TEST_MODELS must be a PostgreSQL URL');
  const {createRequire} = await import('node:module');
  const {Client} = createRequire(new URL('../host/postgres.mjs', import.meta.url))('pg');
  const check = new Client({connectionString:database});
  await check.connect();
  try {
    assert.equal((await check.query("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace LIMIT 1")).rowCount, 0,
      'HUM_TEST_MODELS requires a new, empty disposable database');
  } finally { await check.end(); }
  await exercise(t, {database, readers:1, writers:2});
});

async function exercise(t, options) {
  const {request, json} = await testClient(t, options);
  const spec = await (await request('/openapi.json')).json();
  const families = new Map();
  for (const {name, drafts, parents} of models) {
    const collection = '/' + name, rows = [];
    const links = Object.entries(parents);
    const bodies = drafts.map((draft, i) => ({...draft, ...Object.fromEntries(
      links.map(([field, parent]) => [field, families.get(parent)[i].id]))}));
    const {get, post} = spec.paths[collection];
    const schema = post.requestBody.content['application/json'].schema;
    assert.deepEqual(schema.required.toSorted(), Object.keys(bodies[0]).sort());
    for (const [field] of links) {
      assert.equal(get.parameters.find(p => p.in === 'query' && p.name === field)?.schema.minimum, 1);
      assert.equal(schema.properties[field].minimum, 1);
      assert.equal((await json('POST', collection, {...bodies[0], [field]:2147483647})).status, 409);
      assert.equal((await request(collection + '?' + field + '=0')).status, 400);
    }
    assert.equal((await json('POST', collection, {...bodies[0], revision:1})).status, 422);
    assert.deepEqual(await (await request(collection)).json(), {items:[], next_after:null});
    for (const body of bodies) {
      const result = await json('POST', collection, body);
      assert.equal(result.status, 201, collection);
      const row = await result.json();
      assert.ok(Number.isSafeInteger(row.id) && row.id > 0);
      assert.deepEqual(row, {...body, id:row.id, revision:1});
      rows.push(row);
    }
    families.set(name, rows);
    const first = rows[0], item = collection + '/' + first.id;
    assert.ok(first.id < rows[1].id);
    assert.deepEqual(await (await request(collection + '?size=1')).json(), {items:[first], next_after:first.id});
    assert.deepEqual(await (await request(collection + '?size=1&after=' + first.id)).json(), {items:[rows[1]], next_after:null});
    for (const [field, parent] of links) {
      const p = families.get(parent)[0];
      assert.deepEqual(await (await request(collection + '?' + field + '=' + p.id)).json(), {items:[first], next_after:null});
      assert.equal((await json('DELETE', '/' + parent + '/' + p.id, {revision:p.revision})).status, 409);
      assert.equal((await json('PUT', item, {...bodies[0], revision:1, [field]:2147483647})).status, 409);
      assert.deepEqual(await (await request(item)).json(), first);
    }
    const update = await json('PUT', item, {...bodies[1], revision:1});
    assert.equal(update.status, 200);
    rows[0] = {...bodies[1], id:first.id, revision:2};
    assert.deepEqual(await update.json(), rows[0]);
    assert.equal((await json('PUT', item, {...bodies[0], revision:1})).status, 409);
    assert.equal((await json('DELETE', item, {revision:1})).status, 409);
    assert.deepEqual(await (await request(item)).json(), rows[0]);
    for (const [field, parent] of links) {
      const [oldParent, newParent] = families.get(parent);
      assert.deepEqual(await (await request(collection + '?' + field + '=' + oldParent.id)).json(), {items:[], next_after:null});
      const filtered = collection + '?' + field + '=' + newParent.id + '&size=1';
      assert.deepEqual(await (await request(filtered)).json(), {items:[rows[0]], next_after:first.id});
      assert.deepEqual(await (await request(filtered + '&after=' + first.id)).json(), {items:[rows[1]], next_after:null});
    }
    // Cross the two families so aliasing two filters to one column cannot pass.
    if (links.length > 1) {
      const [[a], [b]] = links, crossed = [];
      for (const field of [a, b]) {
        const draft = {...bodies[1], [field]:bodies[0][field]};
        const response = await json('POST', collection, draft);
        assert.equal(response.status, 201);
        crossed.push(await response.json());
      }
      const filter = async (left, right) => (await request(collection + '?' + a + '=' + left + '&' + b + '=' + right)).json();
      assert.deepEqual(await filter(bodies[0][a], bodies[0][b]), {items:[], next_after:null});
      for (const item of crossed) {
        assert.deepEqual(await filter(item[a], item[b]), {items:[item], next_after:null});
        assert.equal((await json('DELETE', collection + '/' + item.id, {revision:item.revision})).status, 204);
      }
    }
  }
  // Remove children first: restrictions must not outlive the referencing rows.
  for (const {name} of models.toReversed()) {
    for (const {id, revision} of families.get(name)) {
      const item = '/' + name + '/' + id;
      assert.equal((await json('DELETE', item, {revision})).status, 204);
      assert.equal((await request(item)).status, 404);
    }
  }
}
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
  if ((args.length === 1 && ['-h','--help'].includes(args[0])) || (args.length === 2 && ['resource','models'].includes(args[0]) && args[1] === '--help')) {
    console.log(usage);
    return;
  }
  const spec = parse(args), dest = resolve(spec.name);
  if (lstatSync(dest, {throwIfNoEntry:false})) throw new Error(`Destination already exists: ${dest}`);
  const multi = spec.command === 'models', steps = migrations(spec), testFile = `tests/${spec.command}.test.mjs`;
  if (spec.dryRun) {
    const summary = spec.models.map(({name, fields, pageSize}) => `GET, POST /${name}; GET, PUT, DELETE /${name}/:id\nFields: ${fields.map(f => f.name + ':' + f.type + (f.parent ? ':' + f.parent.name : '')).join(', ')}\nPage size: 1–${pageSize}`);
    console.log([`Would create ${dest}.`, ...summary, 'app/BUILD.bazel', 'app/app.css', 'app/src/main.rt',
      ...(multi ? spec.models.map(m => `app/src/${m.module}.rt`) : []), ...steps.filter(s => s.file).map(s => 'app/src/' + s.file),
      testFile, ...(spec.ci ? ['.github/workflows/hum.yml'] : [])].join('\n'));
    return;
  }
  // The server starter supplies the reference stylesheet and its native include link.
  createProject(dest, 'server', spec.ci, project => {
    writeFileSync(join(project, 'app/BUILD.bazel'), build);
    const src = join(project, 'app/src');
    writeFileSync(join(src, 'main.rt'), application(spec, steps));
    if (multi) {
      mkdirSync(join(src, 'migrations'));
      for (const m of spec.models) writeFileSync(join(src, m.module + '.rt'), modelSource(m, spec.models, true), {flag:'wx'});
    }
    for (const s of steps) if (s.file) writeFileSync(join(src, s.file), s.sql, {flag:'wx'});
    writeFileSync(join(project, testFile), multi ? modelTests(spec.models) : httpTests(spec.models[0]), {flag:'wx'});
    unlinkSync(join(project, 'tests/board.test.mjs'));
  });
  console.log(`Created ${dest}\nRun: cd ${spec.name} && ./hum doctor && ./hum test\nStart with ./hum watch, then GET http://127.0.0.1:4317/${spec.models[0].name}. SQLite needs Node 24.16+ LTS or 26.1+.`);
}

try { run(process.argv.slice(2)); }
catch (error) {
  console.error(error.code === 'EEXIST' ? 'Destination already exists.' : error.message);
  if (!error.code) console.error(usage);
  process.exitCode = 1;
}
