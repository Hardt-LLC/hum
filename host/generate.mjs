import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrationsValid, staticStatement } from './database.mjs';
import { createProject } from './new.mjs';
import { adminRoot, adminSource, adminLayout } from './generate-admin.mjs';
import { deskConfig, modelRole, deskExercise, deskPolicyTests, transferSize, transferExercise, transferPolicies } from './generate-desk.mjs';
import { querySource, querySupport, queryTests, relatedExercise } from './generate-query.mjs';

const usage = `Usage: hum generate resource <name> <field>:<type>... [--ci] [--dry-run]
       hum generate models <name> <schema.json> [--admin] [--ci] [--dry-run]
       hum generate models <name> <schema.json> --update [--check] [--plan-json] [--previous old.json]
       hum generate models <name> <schema.json> --update --apply [--previous old.json]
Example: hum generate resource tickets title:text priority:integer active:bool --ci
Example schema: {"models":[{"name":"projects","fields":["title:text"]},{"name":"tasks","fields":["project_id:ref:projects","done:bool"]}]}

Create a new directory named <name> under the current directory. Supply 1–12
required fields: text (1–200 trimmed characters), integer (signed 32-bit), or
bool (true/false). Use lowercase ASCII identifiers, at most 40 characters.
Hum supplies id and revision. --ci adds a test workflow; --dry-run writes nothing.
Add custom routes and OpenAPI in app/src/custom_api.rt. Model updates never replace it.
--admin creates a dashboard. Each model requires its configured admin.role (default: admin).
Add model indexes as lists of 1–3 field names, e.g. "indexes":[["project_id","done"]].
--update previews additive model changes. --apply edits generated files, never the database.
--check exits 0 when current, 2 for valid pending file changes, or 1 on error or drift.
--plan-json prints the validated plan as JSON. Neither preview flag can be used with --apply.
New scalar fields on existing models need typed backfills, e.g. "defaults":{"priority":0}.
To copy live values on alpha.18 or later, add a literal default and "backfill":{"caption":"title"}.
--previous identifies an unmodified alpha.14 project without a model manifest.`;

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

function safeDefault(model, {name, type}, value) {
  const valid = type === 'bool' ? typeof value === 'boolean' : type === 'integer' ?
    Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 : type === 'text' &&
    typeof value === 'string' && value.length > 0 && value.length <= 400 && value.isWellFormed() &&
    !value.includes('\0') && !/^\p{White_Space}|\p{White_Space}$/u.test(value) && [...value].length <= 200;
  if (!valid) throw new Error(`Invalid ${type} default for ${model}.${name}; supply a valid typed scalar literal.`);
}

function model(name, declarations, previous, defaults = {}, indexes = [], admin, backfill = {}) {
  identifier(name, true);
  if (!Array.isArray(declarations) || declarations.length < 1 || declarations.length > 12) throw new Error('Supply between 1 and 12 field definitions per model.');
  if (defaults === null || typeof defaults !== 'object' || Array.isArray(defaults)) throw new Error(`Expected a defaults object for ${name}.`);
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
    const f = {name:field, type, parent, sql:`field_${field}`, col:`COL_${field.toUpperCase()}`};
    if (Object.hasOwn(defaults, field)) {
      safeDefault(name, f, defaults[field]);
      f.default = defaults[field];
    }
    return f;
  });
  for (const key of Object.keys(defaults)) if (!names.has(key)) throw new Error(`No declared field for default ${name}.${key}.`);
  if (backfill === null || typeof backfill !== 'object' || Array.isArray(backfill)) throw new Error(`Expected a backfill object for ${name}.`);
  for (const [target, source] of Object.entries(backfill)) {
    const field = fields.find(f => f.name === target), from = fields.find(f => f.name === source);
    if (!field || !from || field === from || field.parent || field.type !== from.type) {
      throw new Error(`Backfill ${name}.${target} requires a distinct source field of the same scalar type.`);
    }
    field.from = source;
  }
  if (!Array.isArray(indexes) || indexes.length > 8) throw new Error(`Expected at most eight indexes on ${name}.`);
  const seen = new Set(fields.filter(f => f.parent).map(f => f.name));
  for (const keys of indexes) {
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 3 || new Set(keys).size !== keys.length || !keys.every(k => names.has(k))) {
      throw new Error(`Each index on ${name} needs one to three distinct declared fields. Hum appends id.`);
    }
    const id = keys.join(',');
    if (seen.has(id)) throw new Error(`Duplicate index on ${name} (${id}); references are already indexed.`);
    seen.add(id);
  }
  // A page fetches one lookahead row. Bound the worst encoded row (including
  // a six-byte JSON escape per text character) below the 64 KiB SQL reply.
  const bytes = fields.reduce((n, f) => n + Math.max(3, f.name.length) + 6 + (f.type === 'text' ? 1200 : 16), 64);
  return {name, fields, indexes, admin:deskConfig(admin, names), table:`resource_${name}`, sequence:`sequence_${name}`, module:`model_${name}`,
    pageSize:Math.min(64, Math.floor(60000 / bytes) - 1), refs:fields.filter(f => f.parent)};
}

function boundedRead(path, limit, description) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error(`Expected a regular ${description} file of at most ${limit} bytes: ${path}`);
    const buf = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw new Error(`File changed while reading: ${path}`);
    return buf.subarray(0, used);
  } finally { closeSync(fd); }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function parseJson(bytes) {
  const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  // Preserve the typed boundary: a fractional JSON token can round to an integer
  // in JS. Leave it invalid instead of silently baking that rounded value into SQL.
  const doc = JSON.parse(text, (_, value, context) => typeof value === 'number' && !/^-?\d+$/.test(context.source) ? NaN : value);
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
  return doc;
}

function creation(entry) {
  return exactKeys(entry, ['name','fields', ...(Object.hasOwn(entry ?? {}, 'defaults') ? ['defaults'] : []),
    ...(Object.hasOwn(entry ?? {}, 'indexes') ? ['indexes'] : []), ...(Object.hasOwn(entry ?? {}, 'admin') ? ['admin'] : []),
    ...(Object.hasOwn(entry ?? {}, 'backfill') ? ['backfill'] : [])]);
}

function readModels(path) {
  const doc = parseJson(boundedRead(path, 32768, 'JSON schema'));
  if (!exactKeys(doc, ['models']) || !Array.isArray(doc.models) || doc.models.length < 1 || doc.models.length > 8) {
    throw new Error('Expected an object containing only models, an array of 1 to 8 model declarations.');
  }
  const previous = new Map();
  return doc.models.map(entry => {
    if (!creation(entry)) throw new Error('Every model needs name, fields and optionally defaults, backfill, indexes and admin settings.');
    if (previous.has(entry.name)) throw new Error(`Duplicate model '${entry.name}'.`);
    const spec = model(entry.name, entry.fields, previous, entry.defaults, entry.indexes, entry.admin, entry.backfill);
    previous.set(spec.name, spec);
    return spec;
  });
}

function parse([command, name, ...args]) {
  if (!['resource','models'].includes(command)) throw new Error('Expected the resource or models generator.');
  identifier(name, true);
  const values = [], flags = new Set();
  let previous;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) { values.push(arg); continue; }
    if (!['--ci','--dry-run'].includes(arg) && !(command === 'models' && ['--admin','--update','--apply','--previous','--check','--plan-json'].includes(arg))) throw new Error(`Unknown option '${arg}'.`);
    if (flags.has(arg)) throw new Error(`Duplicate option '${arg}'.`);
    flags.add(arg);
    if (arg === '--previous') {
      previous = args[++i];
      if (!previous || previous.startsWith('-')) throw new Error('Supply an old schema path after --previous.');
    }
  }
  const update = flags.has('--update'), apply = flags.has('--apply'), check = flags.has('--check'), planJson = flags.has('--plan-json');
  if ((apply || previous || check || planJson) && !update) throw new Error('--apply, --previous, --check and --plan-json require --update.');
  if (apply && (check || planJson)) throw new Error('--apply cannot be combined with --check or --plan-json; both are read-only.');
  if (update && flags.has('--admin')) throw new Error('--admin is a creation option. Updates keep the project’s original access policy.');
  if (update && (flags.has('--ci') || flags.has('--dry-run'))) throw new Error('--update is already a preview; use --apply to edit files, without --ci or --dry-run.');
  if (command === 'models' && values.length !== 1) throw new Error('Supply exactly one schema.json path.');
  const models = command === 'models' ? readModels(values[0]) : [model(name, values)];
  if (!update && !flags.has('--admin') && models.some(m => m.admin)) throw new Error('Model admin settings require --admin.');
  // undefined = alpha.14/15; false/true = alpha.16 APIs/admin; 2 = new dashboard.
  if (!update && models.some(m => m.fields.some(f => f.from))) throw new Error('A copy backfill is only for adding a scalar to an existing table.');
  return {name, command, models, version:5, ci:flags.has('--ci'), admin:flags.has('--admin') ? 2 : false,
    dryRun:flags.has('--dry-run'), update, apply, previous, check, planJson};
}

function column(f) {
  const {sql, type, parent} = f;
  // SQLite TEXT affinity leaves BLOBs untouched. A length check alone would
  // admit a value the typed JSON row reader cannot represent.
  const check = type === 'text' ? `length(${sql}) BETWEEN 1 AND 200 AND ${sql} = CAST(${sql} AS TEXT)` : type === 'bool' ? `${sql} IN (0,1)` :
    `${sql} BETWEEN ${parent ? 1 : -2147483648} AND 2147483647 AND ${sql} = CAST(${sql} AS INTEGER)`;
  const literal = !Object.hasOwn(f, 'default') ? '' : ' DEFAULT ' + (type === 'text' ? `'${f.default.replaceAll("'", "''")}'` : Number(f.default));
  return `${sql} ${type === 'text' ? 'TEXT' : 'INTEGER'} NOT NULL${literal} CHECK (${check})${parent ? ` REFERENCES ${parent.table}(id) ON DELETE RESTRICT` : ''}`;
}

function schema({name, table, fields}, multi) {
  const columns = fields.map(f => '    ' + column(f));
  // PostgreSQL also creates a relation for each primary key. Keep its name
  // outside the table namespace, including when a model is named foo_pkey.
  return `CREATE TABLE ${table} (\n    id INTEGER ${multi ? `CONSTRAINT pk_row_${name} ` : ''}PRIMARY KEY NOT NULL CHECK (id BETWEEN 1 AND 2147483647),\n    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647 AND revision = CAST(revision AS INTEGER)),\n${columns.join(',\n')}\n)\n`;
}

// Only validated field names reach this point. The ordinal belongs to the model's
// creation history, so reordering the JSON cannot rename a deployed index.
function searchIndex({name, table}, keys, i, steps) {
  const id = `search-${i + 1}-${name}`, columns = keys.map(key => 'field_' + key).join(',');
  steps.push({id, file:`migrations/${String(steps.length + 1).padStart(3,'0')}-${id}.sql`,
    sql:`CREATE INDEX ix_search_${name}_${i + 1} ON ${table}(${columns},id)`});
}

function migrations({command, models}, steps = []) {
  const multi = command === 'models';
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
    model.indexes.forEach((keys, i) => searchIndex(model, keys, i, steps));
  }
  return steps;
}

// Seed this module once. Its contents are never part of the replay or update plan.
const customApiPath = 'app/src/custom_api.rt';
function customApi(first, admin) {
  return `//! App-owned routes and OpenAPI. Edit this file, not the generated registration in main.rt.
use hum::{ApiMethod, ApiOperation, ApiSchema, Database, HttpResult, Request, Response, Router, typed};

const COUNT_PATH: &str = "/_custom/count";

fn count(db: &Database, _: &Request) -> HttpResult {
    let row = db.query("SELECT COUNT(*) AS count FROM ${first.table}", vec![])?.pop().unwrap();
    Ok(Response::json(200, row))
}

pub(super) fn register(app: &mut Router<Database>, ops: &mut Vec<ApiOperation>) {
${admin ? `    // The count reads ${first.name}; use the same role as its generated collection.
    app.require(hum::Policy::AllRoles(&["${modelRole(first)}"]));
` : ''}    app.read(COUNT_PATH, typed!(count; request));
    ops.push(ApiOperation::new(ApiMethod::Get, COUNT_PATH, "Count ${first.name}")
        .json_response(200, ApiSchema::object(vec![("count", ApiSchema::Integer(0, 2147483647), true)]), "Current number of ${first.name}")${admin ? '\n        .response(401, "Sign-in required").response(403, "Collection role required")' : ''});
}
`;
}

function application({name, command, models, admin, version}, steps) {
  const multi = command === 'models';
  const hasText = models.some(m => m.fields.some(f => f.type === 'text'));
  // Scope the hook so its middleware cannot affect generated routes or the OpenAPI snapshot.
  const extensions = version >= 5;
  const registerCustom = !extensions ? '' : admin ? `    app.scope(|app| {
        app.require(hum::Policy::User);
        custom_api::register(app, &mut ops);
    });\n` : '    app.scope(|app| custom_api::register(app, &mut ops));\n';
  return `//! Revision-checked ${name} API. Each successful write request commits one database transaction.
#![dialect(Rust)]

use hum::{ApiMethod, ApiOperation, ApiSchema, Bind, Database, Fields, HttpResult, Invalid, Json, Native, Response, Router, typed};
use hum::query::{Integer, Keyset, Model, Order, Table${hasText ? ', Text' : ''}};
${extensions ? '\nmod custom_api;\n' : ''}${multi ? '\n' + models.map(m => `mod ${m.module};`).join('\n') + '\n' : ''}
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
${admin !== undefined && multi ? querySupport(hasText) : ''}${admin ? adminRoot(name, models, admin === 2) : multi ? '' : '\n' + modelSource(models[0], models, false)}
fn main() -> std::io::Result<()> {
    let mut app = Router::new(Database::new());
${admin === 2 ? `    let mut ops = Vec::new();
${models.map(m => `    app.scope(|app| { app.require(hum::Policy::AllRoles(&["${modelRole(m)}"])); ${m.module}::register(app, &mut ops); });`).join('\n')}
${registerCustom}    app.openapi("${name} API", "1.0", ops);
    app.scope(|app| { app.require(hum::Policy::AnyRole(&[${[...new Set(models.map(modelRole))].map(JSON.stringify).join(', ')}])); register_overview(app); });
${models.map(m => `    app.scope(|app| { app.require(hum::Policy::AllRoles(&["${modelRole(m)}"])); ${m.module}::register_admin(app); });`).join('\n')}` : admin ? `    let mut ops = Vec::new();
    let policy = hum::Policy::AllRoles(&["admin"]);
    app.scope(|app| {
        app.require(policy);
${models.map(m => `        ${m.module}::register(app, &mut ops);`).join('\n')}
    });
    // Snapshot the API before adding HTML. Offline contract export needs no credentials.
    app.openapi("${name} API", "1.0", ops);
    app.scope(|app| {
        app.require(policy);
        register_overview(app);
${models.map(m => `        ${m.module}::register_admin(app);`).join('\n')}
    });` : `    app.read("/", |_, _| Response::text(200, "Collections: ${models.map(m => `/${m.name}`).join(', ')}. See /docs for the API reference.\\n"));
    let mut ops = vec![ApiOperation::new(ApiMethod::Get, "/", "Service overview").response(200, "Collection URLs in plain text")];
${models.map(m => `    ${multi ? m.module+'::' : ''}register(&mut app, &mut ops);`).join('\n')}
${registerCustom}    app.openapi("${name} API", "1.0", ops);`}
    match Native::from_args()? {
        Some(native) => native.stylesheet(include_str!("app.css")).serve_postgres(app, "hum", "hum", MIGRATIONS),
        None => app.run_sql(MIGRATIONS),
    }
}
`;
}

function modelSource({name, fields, table, sequence, refs, pageSize}, models, multi, queries, admin, current = false) {
  const children = models.flatMap(m => m.refs.filter(f => f.parent.name === name).map(f => [m, f]));
  const vis = multi ? 'pub(super) ' : '';
  const lines = fn => fields.map(fn).join('\n');
  const hasText = fields.some(f => f.type === 'text');
  const fieldNames = fields.map(f => JSON.stringify(f.name)).join(', ');
  const formText = admin && hasText;
  const transfer = admin && current;
  const jsonFields = lines(f => `            ("${f.name}", ${f.type === 'text' ? `Json::String(self.${f.name})` : f.type === 'bool' ? `Json::Bool(self.${f.name} == 1)` : `Json::i64(self.${f.name})`}),`);
  const readField = f => f.type === 'text' ? (formText ? `desk::text(f, "${f.name}", form)?` : `f.text("${f.name}", 200)?.to_string()`) :
    f.type === 'bool' ? `f.boolean("${f.name}")?` : `f.i64("${f.name}", ${f.parent ? 1 : -2147483648}, 2147483647)?`;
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
${jsonFields}
        ])
    }${transfer ? `
    fn draft_json(self) -> Json {
        Json::object(vec![
${jsonFields}
        ])
    }` : ''}
}

struct Draft {
${lines(f => `    ${f.name}: ${f.type === 'text' ? 'String' : f.type === 'bool' ? 'bool' : 'i64'},`)}
}
impl Draft {
    fn read(f: &Fields<'_>${formText ? ', form: bool' : ''}) -> Result<Self, Invalid> {
        Ok(Self {
${lines(f => `            ${f.name}: ${readField(f)},`)}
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
        Draft::read(&f${formText ? ', false' : ''})
    }
}
struct Edit { draft: Draft, revision: u32 }
impl<'a> Bind<'a> for Edit {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${fieldNames}, "revision"])?;
        Ok(Self { draft: Draft::read(&f${formText ? ', false' : ''})?, revision: f.u32("revision", 1, MAX)? })
    }
}
${formText ? `struct FormDraft(Draft);
impl<'a> Bind<'a> for FormDraft {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${fieldNames}])?;
        Ok(Self(Draft::read(&f, true)?))
    }
}
struct FormEdit(Edit);
impl<'a> Bind<'a> for FormEdit {
    fn bind(f: Fields<'a>) -> Result<Self, Invalid> {
        f.only(&[${fieldNames}, "revision"])?;
        Ok(Self(Edit { draft: Draft::read(&f, true)?, revision: f.u32("revision", 1, MAX)? }))
    }
}
` : ''}struct Page { after: Option<i64>, size: u32${refs.map(f => `, ${f.name}: Option<i64>`).join('')} }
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

${transfer ? `fn create(db: &mut Database, draft: Draft) -> HttpResult {
    Ok(Response::json(201, insert_record(db, draft)?.json()))
}
fn insert_record(db: &mut Database, draft: Draft) -> Result<Record, Response> {` : 'fn create(db: &mut Database, draft: Draft) -> HttpResult {'}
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
    ${transfer ? 'Ok(row)' : 'Ok(Response::json(201, row.json()))'}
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
${queries ? '    register_queries(app, ops);\n' : ''}    use ApiMethod::*;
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

const adminFixture = (modern,current) => `import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

async function adminClient(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-admin-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const keys = join(dir,'keys');
  function issue(...flags) {
    const key = execFileSync('./hum', ['key','operator',keys,...flags], {encoding:'utf8'}).trim();
    return {headers:{Authorization:'Bearer ' + key}};
  }
  const admin = issue('--roles',${modern ? "[...new Set(models.map(m => m.role))].join(',')" : "'admin'"}), viewer = issue();${modern ? `
  const roleKeys = new Map([...new Set(models.map(m => m.role))].map(role => [role,issue('--roles',role)]));` : ''}
  const client = await testClient(t, {...options, keys});
  const collection = '/' + models[0].name;
  for (const target of ['/', '/admin' + collection, collection, collection + '/_query/rows']) {
    assert.equal((await client.request(target)).status, 401);
    assert.equal((await client.request(target, viewer)).status, 403);
  }
  assert.equal((await client.json('POST', collection, models[0].drafts[0], viewer)).status, 403);
  assert.equal((await client.form('/admin' + collection, models[0].drafts[0], viewer)).status, 403);
  assert.equal((await client.request('/', admin)).status, 200);
${modern ? deskPolicyTests : ''}${current ? transferPolicies : ''}  return {
    request: target => client.request(target, admin),
    json: (method, target, body) => client.json(method, target, body, admin),
    form: (target, body) => client.form(target, body, admin),${modern ? `
    asRole: (target, role) => client.request(target, roleKeys.get(role)),` : ''}
  };
}

test('missing operator configuration never makes data public', async t => {
  const {request} = await testClient(t);
  for (const target of ['/', '/' + models[0].name, '/admin/' + models[0].name]) {
    assert.equal((await request(target, {headers:{'X-Hum-User':'operator','X-Hum-Roles':'admin'}})).status, 401);
  }
});
`;

const adminExercise = `    // HTML and JSON share the same record, revision and conditional writes.
    const screens = '/admin' + collection;
    assert.equal((await request(screens + '/new')).status, 200);
    const created = await form(screens, bodies[0]);
    assert.equal(created.status, 303);
    const detail = created.headers.get('location');
    assert.ok(detail.startsWith(screens + '/'));
    const api = detail.slice('/admin'.length);
    const saved = await (await request(api)).json();
    assert.deepEqual(saved, {...bodies[0], id:saved.id, revision:1});
    for (const page of [screens, detail, detail + '/edit']) assert.equal((await request(page)).status, 200);
    assert.equal((await form(detail + '/edit', {...bodies[1], revision:1})).status, 303);
    assert.equal((await form(detail + '/edit', {...bodies[0], revision:1})).status, 409);
    assert.equal((await form(detail + '/delete', {revision:1})).status, 409);
    assert.deepEqual(await (await request(api)).json(), {...bodies[1], id:saved.id, revision:2});
    assert.equal((await form(detail + '/delete', {revision:2})).status, 303);
    assert.equal((await request(api)).status, 404);
    const text = Object.keys(drafts[0]).find(k => typeof drafts[0][k] === 'string');
    if (text) {
      const browserText = 'a'.repeat(198) + '\\r\\nb';
      for (const stored of ['a'.repeat(198) + '\\nb', 'first\\r\\nsecond', 'first\\rsecond']) {
        const record = await (await json('POST', collection, {...bodies[0],[text]:stored})).json();
        const edit = screens + '/' + record.id + '/edit';
        const url = collection + '/' + record.id;
        const fields = {...bodies[1], [text]:stored.replace(/\\r\\n?|\\n/g,'\\r\\n'), revision:1};
        assert.equal((await form(edit,fields)).status,303);
        assert.equal((await (await request(url)).json())[text],stored);
        assert.equal((await form(edit,{...fields, [text]:browserText, revision:2})).status,303);
        assert.equal((await (await request(url)).json())[text],browserText.replace('\\r',''));
        assert.equal((await form(edit,{...fields,[text]:browserText+'c',revision:3})).status,422);
        assert.equal((await json('DELETE',url,{revision:3})).status,204);
      }
    }
`;

function modelTests(models, admin, current) {
  const fixtures = models.map(m => ({name:m.name,
    ...(admin === 2 ? {role:modelRole(m), ...(m.admin ? {screen:m.admin} : {}), ...(current ? {transfer:transferSize(m)} : {})} : {}),
    drafts:[sample(m.fields, false),sample(m.fields, true)], parents:Object.fromEntries(m.refs.map(f => [f.name,f.parent.name]))}));
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';
${admin ? adminFixture(admin === 2,current) : ''}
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
  const ${admin ? `{request, json, form${admin === 2 ? ', asRole' : ''}} = await adminClient` : '{request, json} = await testClient'}(t, options);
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
${models.some(m => m.fields.some(f => Object.hasOwn(f,'default'))) ? `    // A database backfill must not silently make a required HTTP input optional.
    for (const [field, value] of Object.entries(drafts[0])) {
      const type = typeof value === 'number' ? 'integer' : typeof value;
      assert.equal(schema.properties[field].type, type, collection + '.' + field);
      const incomplete = {...bodies[0]}; delete incomplete[field];
      const omitted = await json('POST', collection, incomplete);
      assert.equal(omitted.status, 422);
      assert.equal((await omitted.json()).field, field);
    }
` : ''}    for (const [field] of links) {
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
${admin ? adminExercise : ''}${admin === 2 ? deskExercise : ''}${current && admin ? transferExercise : ''}${current ? relatedExercise(Boolean(admin)) : ''}  }
${admin !== undefined ? queryTests(models) + '\n' : ''}  // Remove children first: restrictions must not outlive the referencing rows.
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

const manifestPath = '.hum-models.json', transactionPath = '.hum-models-update';
const manifestLimit = 128 * 1024;
const declaration = f => `${f.name}:${f.type}${f.parent ? ':' + f.parent.name : ''}`;
const describeField = f => declaration(f) + (Object.hasOwn(f, 'default') ? ` (default ${JSON.stringify(f.default)})` : '');

function createEvent(m) {
  const defaults = m.fields.filter(f => Object.hasOwn(f, 'default'));
  return {name:m.name, fields:m.fields.map(declaration), ...(defaults.length ?
    {defaults:Object.fromEntries(defaults.map(f => [f.name, f.default]))} : {}), ...(m.indexes.length ? {indexes:m.indexes} : {}), ...(m.admin ? {admin:m.admin} : {})};
}

// This is an instruction history, not a list of writable paths or executable SQL.
// Replay derives all owned paths and every byte of the prior output independently.
function replay(name, events, admin, version) {
  if (!Array.isArray(events) || !events.length || events.length > 128) throw new Error('Invalid model manifest history.');
  const byName = new Map(), steps = [];
  for (const event of events) {
    if (creation(event)) {
      if (byName.size >= 8 || byName.has(event.name) || Object.hasOwn(event,'backfill')) throw new Error('Invalid model creation in manifest.');
      if (event.admin !== undefined && admin !== 2) throw new Error('This project cannot apply model admin settings.');
      const m = model(event.name, event.fields, byName, event.defaults, event.indexes, event.admin);
      byName.set(m.name, m);
      migrations({command:'models', models:[m]}, steps);
    } else if (exactKeys(event, ['name','screen'])) {
      const prior = byName.get(event.name);
      if (admin !== 2 || !prior) throw new Error('Invalid screen update in manifest.');
      const next = deskConfig(event.screen, new Set(prior.fields.map(f => f.name)));
      if ((next?.role ?? 'admin') !== modelRole(prior)) throw new Error('An update cannot change a model role.');
      prior.admin = next;
    } else if (exactKeys(event, ['name','index'])) {
      const prior = byName.get(event.name);
      if (!prior) throw new Error('Index on unknown model in manifest.');
      const shape = createEvent(prior);
      const m = model(prior.name, shape.fields, byName, shape.defaults, [...prior.indexes, event.index], prior.admin, copySources(prior));
      searchIndex(m, event.index, prior.indexes.length, steps);
      byName.set(m.name, m);
    } else if (exactKeys(event, ['name','add','default']) || (version >= 4 && exactKeys(event, ['name','add','default','from']))) {
      const prior = byName.get(event.name);
      if (!prior || typeof event.add !== 'string') throw new Error('Invalid field addition in manifest.');
      const key = event.add.split(':')[0], shape = createEvent(prior);
      const sources = copySources(prior);
      if (Object.hasOwn(event, 'from')) sources[key] = event.from;
      const m = model(prior.name, [...shape.fields,event.add], byName, {...shape.defaults, [key]:event.default}, prior.indexes, prior.admin, sources);
      const f = m.fields.at(-1), number = steps.length + 1, id = `add-${number}-${f.name}`;
      byName.set(m.name, m);
      steps.push({id, file:`migrations/${String(number).padStart(3,'0')}-${id}.sql`, sql:`ALTER TABLE ${m.table} ADD COLUMN ${column(f)}`});
      if (f.from) {
        const id = `copy-${number + 1}-${f.name}`;
        steps.push({id, file:`migrations/${String(number + 1).padStart(3,'0')}-${id}.sql`, sql:`UPDATE ${m.table} SET ${f.sql} = field_${f.from}`});
      }
    } else throw new Error('Invalid entry in model manifest.');
  }
  validateSteps(steps);
  return {name, command:'models', models:[...byName.values()], steps, admin, version};
}

function validateSteps(steps) {
  try {
    migrationsValid(steps.map(({id, sql}) => ({id,sql})));
    for (const {sql} of steps) staticStatement('migrate', sql, 0);
  } catch { throw new Error('Generated migrations exceed the portable SQL limits (128 steps, 8 KiB each, 64 KiB in total).'); }
}

// v1 projects carry their own older runtime, without typed text cursors or role keys.
// Preserve their CRUD templates when appending migrations, never silently swap libraries.
function manifest(name, events, admin, version) {
  const doc = admin === undefined ? {version:1, name, events} : {version, name, admin:Boolean(admin), events};
  const text = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(text) > manifestLimit) throw new Error('Model history exceeds the 128 KiB manifest limit.');
  return text;
}

function modelFiles(spec) {
  const {models, steps, admin, version} = spec, queries = admin !== undefined, current = version >= 4;
  return new Map([
    ['app/BUILD.bazel', build], ...steps.map(s => ['app/src/' + s.file, s.sql]),
    ...models.map(m => [`app/src/${m.module}.rt`, modelSource(m, models, true, queries, admin, current) +
      (queries ? querySource(m, models, admin === 2, current) : '') + (admin ? adminSource(m, models, admin === 2, current) : '')]),
    ['app/src/main.rt', application(spec, steps)], ['tests/models.test.mjs', modelTests(models, admin, current)],
  ]);
}

export function renderModelHistory(name, events, admin, version) {
  return modelFiles(replay(name, events, admin, version));
}

function copySources(model) {
  return Object.fromEntries(model.fields.filter(f => f.from).map(f => [f.name,f.from]));
}

function additions(oldModels, newModels, version) {
  const changes = [], diff = [], errors = [];
  for (const old of oldModels) {
    const next = newModels.find(m => m.name === old.name);
    if (!next) { errors.push(`- model ${old.name} (removal or rename)`); continue; }
    if (modelRole(old) !== modelRole(next)) errors.push(`~ ${old.name}: keep the existing admin role when updating`);
    for (const f of old.fields) {
      const replacement = next.fields.find(r => r.name === f.name), label = `${old.name}.${f.name}`;
      if (!replacement) errors.push(`- ${label} (removal or rename)`);
      else if (declaration(f) !== declaration(replacement)) errors.push(`~ ${label}: ${declaration(f)} -> ${declaration(replacement)}`);
      else if (Object.hasOwn(replacement, 'default') && replacement.default !== f.default) errors.push(`~ ${label}: cannot change an existing column default`);
      else if (replacement.from && replacement.from !== f.from) errors.push(`~ ${label}: cannot change an applied backfill`);
    }
    for (const f of next.fields.filter(f => !old.fields.some(r => r.name === f.name))) {
      const label = `${old.name}.${declaration(f)}`;
      if (f.parent) errors.push(`+ ${label}: cannot backfill a new required relationship on an existing model`);
      else if (!Object.hasOwn(f,'default')) errors.push(`+ ${label}: missing typed default for existing rows`);
      else if (f.from && (version < 4 || !old.fields.some(source => source.name === f.from))) errors.push(`+ ${label}: copy from an existing field on an alpha.18 or later project`);
      else {
        diff.push(`+ ${old.name}.${describeField(f)}${f.from ? `; copy existing rows from ${old.name}.${f.from}` : ''}`);
        changes.push({name:old.name, add:declaration(f), default:f.default, ...(f.from ? {from:f.from} : {})});
      }
    }
    const current = new Set(old.indexes.map(k => k.join(',')));
    for (const keys of next.indexes) {
      if (current.delete(keys.join(','))) continue;
      diff.push(`+ index ${old.name} (${keys.join(', ')}, id)`);
      changes.push({name:old.name, index:keys});
    }
    for (const keys of current) errors.push(`- index ${old.name} (${keys},id) (removal or replacement)`);
    if (JSON.stringify(old.admin) !== JSON.stringify(next.admin) && modelRole(old) === modelRole(next)) {
      if (!next.admin) errors.push(`~ ${old.name}: keep or explicitly replace the existing admin settings`);
      else {
        diff.push(`~ ${old.name}: update screen settings`);
        changes.push({name:old.name, screen:next.admin});
      }
    }
    if (next.pageSize < old.pageSize) diff.push(`~ GET /${old.name}: maximum page size ${old.pageSize} -> ${next.pageSize}`);
  }
  for (const m of newModels.filter(m => !oldModels.some(old => old.name === m.name))) {
    if (m.fields.some(f => f.from)) errors.push(`+ ${m.name}: a new table has no rows to backfill`);
    diff.push(`+ model ${m.name} (${m.fields.map(describeField).join(', ')})`);
    changes.push(createEvent(m));
  }
  if (errors.length) throw new Error(['Incompatible model update; no files changed:', ...errors, ...diff].join('\n'));
  return {changes, diff};
}

const stat = path => lstatSync(path, {throwIfNoEntry:false});

// All relative names below are generator-owned constants or validated identifiers.
// Check every containing directory (not realpath: a symlink inside the project is not ownership).
function checkedPath(root, relative) {
  let dir = root;
  for (const part of ['', ...relative.split('/').slice(0,-1)]) {
    if (part) dir = join(dir, part);
    if (!stat(dir)?.isDirectory()) throw new Error(`Expected a project directory, not a missing path or symlink: ${dir}`);
  }
  return join(root, relative);
}

function matches(path, expected) {
  const info = stat(path);
  if (expected === undefined) {
    if (info) throw new Error(`Refusing to overwrite existing file: ${path}`);
  } else {
    const bytes = Buffer.from(expected);
    if (!info?.isFile() || info.nlink !== 1 || info.size !== bytes.length || !boundedRead(path, bytes.length, 'generated').equals(bytes)) {
      throw new Error(`Missing, linked or modified generated file: ${path}. No automatic merge is safe.`);
    }
  }
  return info;
}

function updateProject(spec, root) {
  const lock = checkedPath(root, transactionPath), file = join(root, manifestPath);
  function requireUnlocked() {
    if (stat(lock)) throw new Error(`An update is running or was interrupted. Inspect ${lock} and restore the last consistent project before retrying.`);
  }
  requireUnlocked();
  let events, priorManifest, admin, version = 1;
  const state = stat(file);
  if (state) {
    if (spec.previous) throw new Error('--previous is only for projects without a model manifest.');
    if (!state.isFile() || state.nlink !== 1) throw new Error(`Expected a regular model manifest, not a link: ${file}`);
    const bytes = boundedRead(file, manifestLimit, 'model manifest'), doc = parseJson(bytes);
    version = doc.version;
    if (exactKeys(doc, ['version','name','admin','events']) && (version === 4 || version === 5) && typeof doc.admin === 'boolean') admin = doc.admin ? 2 : false;
    else if (exactKeys(doc, ['version','name','admin','events']) && doc.version === 2 && typeof doc.admin === 'boolean') admin = doc.admin;
    else if (exactKeys(doc, ['version','name','admin','events']) && doc.version === 3 && doc.admin === true) admin = 2;
    else if (!exactKeys(doc, ['version','name','events']) || doc.version !== 1) throw new Error('Invalid model manifest version or settings.');
    if (doc.name !== spec.name) throw new Error('Model manifest project name does not match.');
    events = doc.events;
    // Structural validation precedes serialization of untrusted input.
    priorManifest = bytes.toString('utf8');
  } else {
    if (!spec.previous) throw new Error('No model manifest. For an unmodified alpha.14 models project, supply --previous old.json.');
    const previous = readModels(spec.previous);
    if (previous.some(m => m.fields.some(f => f.from))) throw new Error('An alpha.14 declaration cannot contain copy backfills.');
    events = previous.map(createEvent);
    if (events.some(e => e.defaults || e.indexes)) throw new Error('An alpha.14 declaration cannot contain defaults or indexes.');
  }
  if (admin !== 2 && spec.models.some(m => m.admin)) throw new Error('This project cannot apply model admin settings.');
  const old = replay(spec.name, events, admin, version), before = modelFiles(old);
  if (priorManifest !== undefined) {
    if (manifest(spec.name, events, admin, version) !== priorManifest) throw new Error('Model manifest was modified; restore the generated version.');
    before.set(manifestPath, priorManifest);
  }
  const {changes, diff} = additions(old.models, spec.models, version);
  const history = events.concat(changes);
  const next = changes.length ? replay(spec.name, history, admin, version) : old;
  const after = changes.length ? modelFiles(next) : new Map(before);
  after.set(manifestPath, manifest(spec.name, history, admin, version));
  const check = () => {
    for (const [rel] of after) matches(checkedPath(root, rel), before.get(rel));
    if (version >= 5) {
      const hook = stat(checkedPath(root, customApiPath));
      if (!hook?.isFile() || hook.nlink !== 1) throw new Error(`Restore ${customApiPath} as a regular, unlinked file. Hum never regenerates app-owned code.`);
    }
    // A leftover numbered SQL step may belong to an interrupted or hand-edited
    // history. Do not silently generate a second history beside it.
    const dir = opendirSync(join(root, 'app/src/migrations'));
    try {
      for (let entry; (entry = dir.readSync());) {
        if (/^\d+-.*\.sql$/i.test(entry.name) && !before.has('app/src/migrations/' + entry.name)) throw new Error(`Untracked migration ${entry.name}; reconcile the existing history first.`);
      }
    } finally { dir.closeSync(); }
  };
  check();
  requireUnlocked();
  const modifications = [...after.keys()].filter(rel => after.get(rel) !== before.get(rel));
  const pending = modifications.length !== 0;
  if (spec.planJson) {
    // Project only replay-derived identifiers and limits, never SQL, defaults, admin settings or source text.
    const pageSizes = [];
    for (const m of next.models) {
      const before = old.models.find(prior => prior.name === m.name)?.pageSize ?? null;
      if (before !== m.pageSize) pageSizes.push({model:m.name, before, after:m.pageSize});
    }
    console.log(JSON.stringify({version:1, project:spec.name, pending,
      migrations:next.steps.slice(old.steps.length).map(({id,file}) => ({id, path:'app/src/' + file})),
      files:modifications.map(path => ({action:before.has(path) ? 'edit' : 'create', path})), pageSizes}));
    return spec.check && pending ? 2 : 0;
  }
  if (!pending) { console.log('No model changes. No files or database changed.'); return; }
  if (spec.check) {
    console.log(`Model update pending for ${spec.name}. Run --update without --check to review the files; no files or database changed.`);
    return 2;
  }
  if (!priorManifest) diff.unshift('+ adopt matching alpha.14 generated files');
  console.log([`Model update for ${spec.name}:`, ...diff, 'Files:', ...modifications.map(rel => `  ${before.has(rel) ? 'edit' : 'create'} ${rel}`)].join('\n'));
  if (!spec.apply) { console.log('Plan only. Add --apply to write these files; no database connection is made.'); return; }
  publish(root, lock, modifications, before, after, check);
  console.log(`Updated files only. Review the changes, then run cd ${spec.name} && ./hum build && ./hum migrate separately.`);
}

// A private transaction directory is also the inter-process lock. Stage everything
// before publication, keep originals until commit, publish the manifest last, and
// never replace an unexpected destination. A killed process leaves a recovery map.
function publish(root, lock, modifications, before, after, check) {
  try { mkdirSync(lock, {mode:0o700}); }
  catch (err) {
    if (err.code === 'EEXIST') throw new Error(`Update already running or interrupted: ${lock}`);
    throw err;
  }
  const owned = stat(lock);
  function checkLock() {
    const current = stat(checkedPath(root, transactionPath));
    if (!current?.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) throw new Error(`Transaction directory moved or replaced: ${lock}`);
  }
  const records = modifications.map((rel, i) => ({rel, old:join(lock, `${i}.old`), staged:join(lock, `${i}.new`)}));
  const index = join(lock, 'paths.json');
  let cleanup = true;
  try {
    check();
    writeFileSync(index, JSON.stringify(modifications, null, 2) + '\n', {flag:'wx'});
    for (const r of records) {
      checkLock();
      const info = stat(checkedPath(root, r.rel));
      writeFileSync(r.staged, after.get(r.rel), {flag:'wx', mode:info ? info.mode & 0o777 : 0o666});
      if (info) chmodSync(r.staged, info.mode & 0o777);
    }
    for (const r of records) {
      checkLock();
      const target = checkedPath(root, r.rel), expected = before.get(r.rel);
      matches(target, expected);
      if (expected !== undefined) {
        renameSync(target, r.old);
        r.moved = true;
        matches(r.old, expected);
      }
      linkSync(r.staged, checkedPath(root, r.rel));
      r.published = true;
    }
    // A writer may still hold the original inode open after rename. If it
    // saved during publication, roll back to that inode, including the edit.
    checkLock();
    for (const r of records) if (r.moved) matches(r.old, before.get(r.rel));
  } catch (failure) {
    try {
      for (const r of records.toReversed()) {
        if (!r.moved && !r.published) continue;
        checkLock();
        const target = checkedPath(root, r.rel);
        if (r.published) {
          const source = stat(r.staged), current = stat(target);
          if (source?.ino !== current?.ino || source?.dev !== current?.dev || !boundedRead(target, Buffer.byteLength(after.get(r.rel)), 'generated').equals(Buffer.from(after.get(r.rel)))) throw new Error(`Changed during rollback: ${target}`);
          unlinkSync(target);
        }
        if (r.moved) linkSync(r.old, target);
      }
    } catch (recovery) {
      cleanup = false;
      throw new Error(`Update stopped: ${failure.message}. Rollback stopped: ${recovery.message}. Inspect backups and paths.json in ${lock}.`);
    }
    throw failure;
  } finally {
    if (cleanup) {
      checkLock();
      for (const r of records) for (const path of [r.staged,r.old]) if (stat(path)) unlinkSync(path);
      if (stat(index)) unlinkSync(index);
      rmdirSync(lock);
    }
  }
}

function run(args) {
  if ((args.length === 1 && ['-h','--help'].includes(args[0])) || (args.length === 2 && ['resource','models'].includes(args[0]) && args[1] === '--help')) {
    console.log(usage);
    return;
  }
  const spec = parse(args), dest = resolve(spec.name);
  if (spec.update) return updateProject(spec, dest);
  if (lstatSync(dest, {throwIfNoEntry:false})) throw new Error(`Destination already exists: ${dest}`);
  const multi = spec.command === 'models', steps = migrations(spec), testFile = `tests/${spec.command}.test.mjs`;
  if (multi) validateSteps(steps);
  const state = multi ? manifest(spec.name, spec.models.map(createEvent), spec.admin, spec.version) : undefined;
  if (spec.dryRun) {
    const summary = spec.models.map(({name, fields, pageSize}) => `GET, POST /${name}; GET, PUT, DELETE /${name}/:id\nFields: ${fields.map(describeField).join(', ')}\nPage size: 1–${pageSize}`);
    if (multi) for (const m of spec.models) {
      summary.push(`GET /${m.name}/_query/rows, /${m.name}/_query/summary`);
      if (m.refs.some(f => f.parent.fields.some(k => k.type === 'text'))) summary.push(`GET /${m.name}/_query/related/:field (parent text and child filters)`);
      if (spec.admin) summary.push(`Role ${modelRole(m)}: /admin/${m.name} (search, filter, sort, create, edit, delete, bulk delete, import/export up to ${transferSize(m)} records)`);
      for (const keys of m.indexes) summary.push(`Index: ${m.name} (${keys.join(', ')}, id)`);
    }
    console.log([`Would create ${dest}.`, ...summary, `GET /_custom/count (app-owned count of ${spec.models[0].name})`,
      'app/BUILD.bazel', 'app/app.css', 'app/src/main.rt', customApiPath,
      ...(multi ? spec.models.map(m => `app/src/${m.module}.rt`) : []), ...steps.filter(s => s.file).map(s => 'app/src/' + s.file),
      ...(spec.admin === 2 ? ['app/src/admin_layout.rt'] : []), testFile, ...(multi ? [manifestPath] : []), ...(spec.ci ? ['.github/workflows/hum.yml'] : [])].join('\n'));
    return;
  }
  // The server starter supplies the reference stylesheet and its native include link.
  createProject(dest, 'server', spec.ci, project => {
    writeFileSync(join(project, customApiPath), customApi(spec.models[0], spec.admin), {flag:'wx'});
    if (multi) {
      mkdirSync(join(project, 'app/src/migrations'));
      if (spec.admin) writeFileSync(join(project, 'app/app.css'), readFileSync(new URL('./admin.css', import.meta.url)));
      if (spec.admin === 2) writeFileSync(join(project, 'app/src/admin_layout.rt'), adminLayout(spec.name), {flag:'wx'});
      for (const [path, text] of modelFiles({...spec, steps})) {
        writeFileSync(join(project, path), text, {flag:['app/src/main.rt','app/BUILD.bazel'].includes(path) ? 'w' : 'wx'});
      }
      writeFileSync(join(project, manifestPath), state, {flag:'wx'});
    } else {
      writeFileSync(join(project, 'app/BUILD.bazel'), build);
      writeFileSync(join(project, 'app/src/main.rt'), application(spec, steps));
      for (const s of steps) if (s.file) writeFileSync(join(project, 'app/src', s.file), s.sql, {flag:'wx'});
      writeFileSync(join(project, testFile), httpTests(spec.models[0]), {flag:'wx'});
    }
    unlinkSync(join(project, 'tests/board.test.mjs'));
  });
  const start = spec.admin ? `Issue a key outside the project and save the printed value:\nkeys=$(mktemp -d)/keys\n./hum key operator "$keys" --roles ${[...new Set(spec.models.map(modelRole))].join(',')}\nHUM_KEYS="$keys" ./hum watch\nOpen http://hum-4317.localhost:4317/ and sign in.` :
    `Start with ./hum watch, then GET http://127.0.0.1:4317/${spec.models[0].name}.`;
  console.log(`Created ${dest}\nAdd routes and OpenAPI in ${customApiPath}.\nRun: cd ${spec.name} && ./hum doctor && ./hum test\n${start} SQLite needs Node 24.16+ LTS or 26.1+.`);
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) try { process.exitCode = run(process.argv.slice(2)) ?? 0; }
catch (error) {
  console.error(error.code === 'EEXIST' ? 'Destination already exists.' : error.message);
  if (!error.code) console.error(usage);
  process.exitCode = 1;
}
