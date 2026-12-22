import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// The router protocol is independent of the driver's transport and timing.
// Loading this module does not load either driver or require a PostgreSQL install.
function postgres(database) {
  if (typeof database === 'string' && /^postgres(?:ql)?:\/\//i.test(database)) return true;
  // A mistyped DSN must not become a local filename containing credentials.
  if (typeof database === 'string' && /^\s*(?:postgres(?:ql)?:|[a-z][a-z0-9+.-]*:\/\/)/i.test(database)) {
    throw new Error('Could not open or migrate SQL database');
  }
  return false;
}

export async function openDatabase(database, steps, disconnect, expectedFile, reviewed) {
  if (postgres(database)) {
    const {openPostgres} = await import('./postgres.mjs');
    return openPostgres(database, steps, disconnect, undefined, reviewed);
  }
  const {openSql} = await import('./sql.mjs');
  return openSql(database, steps, expectedFile, reviewed);
}

export async function migrationStatus(database, steps, reviewed) {
  try {
    migrationsValid(steps, reviewed);
    const driver = postgres(database) ? await import('./postgres.mjs') : await import('./sql.mjs');
    return await driver.appliedMigrations(database, steps, reviewed);
  } catch {
    throw new Error('Could not inspect SQL migration history');
  }
}

// Strict migrations accept an embedded prefix. A rolling host only observes
// one of two complete histories; a partially installed expansion is not safe.
export function appliedPrefix(rows, steps, reviewed) {
  const declared = reviewed ?? steps;
  let next = 0;
  for (const row of rows) {
    const step = declared[next];
    if (row.step !== next + 1 || !step || step.id !== row.id || step.sql !== row.sql) throw invalid();
    next++;
  }
  if (reviewed !== undefined && next !== steps.length && next !== reviewed.length) throw invalid();
  return next;
}

export const maxBytes = 65536, maxRows = 256, maxCalls = 128;
export const invalid = () => new Error('Invalid SQL operation');
const verbs = {query: /^SELECT\b/i, execute: /^(?:INSERT|DELETE|UPDATE)\b/i,
  migrate: /^(?:CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX)|INSERT|UPDATE|DELETE)\b/i};

// Mask literals before inspecting SQL. A remaining quote means an unterminated
// literal. Preserve SQLite's alternate spelling for the temporary schema.
export function staticStatement(mode, sql, count) {
  if (typeof sql !== 'string' || sql.length > 8192 || Buffer.byteLength(sql) > 8192 ||
      !sql.isWellFormed() || sql.includes('\0')) throw invalid();
  const source = sql.trim();
  const tokens = source.replace(/'(?:[^']|'')*'/g, literal => /^'temp'$/i.test(literal) ? 'temp' : '#');
  if (!verbs[mode].test(tokens) || /['"`\[\]:@$]|--|\/\*|;(?=.)|\?\d|\b(?:ROLLBACK|WITH)\b|\btemp\s*\./is.test(tokens) ||
      (tokens.match(/\?/g)?.length ?? 0) !== count || (mode !== 'query' && /\bRETURNING\b/i.test(tokens))) throw invalid();
  return {source, tokens};
}

// Read once per host, not once per connection. Limit the actual read even if
// the file grows after fstat. O_NONBLOCK lets us reject FIFOs without hanging.
export function loadMigrationCompat(path) {
  if (path === undefined) return;
  let fd;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 2 * maxBytes) throw invalid();
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size !== stat.size) throw invalid();
    const json = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, size));
    const steps = JSON.parse(json);
    migrationsValid(steps);
    if (!steps.length) throw invalid();
    // JSON.parse keeps the last duplicate key. Reject ambiguous approvals,
    // counting member separators outside strings after checking the shape.
    let members = 0;
    for (const token of json.matchAll(/"(?:[^"\\]|\\.)*"|:/gs)) if (token[0] === ':') members++;
    if (members !== 2 * steps.length) throw invalid();
    for (const step of steps) Object.freeze(step);
    return Object.freeze(steps);
  } catch {
    throw new Error('Expected a bounded UTF-8 migration manifest file for HUM_MIGRATIONS_COMPAT.');
  } finally { if (fd !== undefined) closeSync(fd); }
}

// This is an eligibility filter, NOT a compatibility proof. Permit simple
// additive DDL only; the operator must review constraints and both binaries.
const ident = '[a-z_][a-z_0-9]{0,62}';
const newTable = new RegExp(`^CREATE\\s+TABLE\\s+${ident}\\s*(?=\\()`, 'i');
const newIndex = new RegExp(`^CREATE\\s+INDEX\\s+${ident}\\s+ON\\s+${ident}\\s*\\(\\s*${ident}(?:\\s*,\\s*${ident})*\\s*\\)$`, 'i');
const newColumn = new RegExp(`^ALTER\\s+TABLE\\s+${ident}\\s+ADD\\s+COLUMN\\s+${ident}\\s+(?:TEXT|INTEGER|BIGINT|REAL)` +
  `(?:(?:\\s+NOT\\s+NULL)?\\s+DEFAULT\\s+(?:#|-?\\d+))?(?:\\s+CHECK\\s*(?=\\()|$)`, 'i');
function oneGroup(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i === text.length - 1;
  }
  return false;
}
function expansion(sql) {
  const {source} = staticStatement('migrate', sql, 0);
  const shape = source.replace(/'(?:[^']|'')*'/g, '#').replace(/;$/, '').trimEnd();
  if (/\b(?:hum_migrations|sqlite_\w*|pg_\w*|information_schema)\b/i.test(shape)) throw invalid();
  if (newIndex.test(shape)) return;
  const table = newTable.exec(shape);
  if (table && oneGroup(shape.slice(table[0].length).replace(/\s+STRICT$/i, ''))) return;
  const column = newColumn.exec(shape);
  if (column && (column[0].length === shape.length || oneGroup(shape.slice(column[0].length)))) return;
  throw invalid();
}

export function migrationsValid(steps, reviewed) {
  if (!Array.isArray(steps) || steps.length > 128) throw invalid();
  const seen = new Set();
  let size = 2;
  for (const step of steps) {
    if (!step || !Object.hasOwn(step, 'id') || !Object.hasOwn(step, 'sql') || typeof step.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || seen.has(step.id) || typeof step.sql !== 'string' ||
        step.sql.length > 8192 || Object.keys(step).length !== 2) throw invalid();
    size += Buffer.byteLength(JSON.stringify(step)) + (seen.size ? 1 : 0);
    if (size > maxBytes) throw invalid();
    seen.add(step.id);
  }
  if (reviewed !== undefined) {
    migrationsValid(reviewed);
    if (reviewed.length <= steps.length) throw invalid();
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].id !== reviewed[i].id || steps[i].sql !== reviewed[i].sql) throw invalid();
    }
    for (let i = steps.length; i < reviewed.length; i++) expansion(reviewed[i].sql);
  }
}

function exactNumber(key, value, context) {
  if (typeof value === 'number' && !/^-?\d+$/.test(context.source)) throw invalid();
  return value;
}

export function parseCall(payload) {
  if (typeof payload !== 'string' || payload.length > maxBytes || Buffer.byteLength(payload) > maxBytes || /[\r\n]/.test(payload)) throw invalid();
  // Only a digit followed by a decimal point or exponent can turn a
  // non-integer spelling into an integer. Avoid constructing reviver contexts
  // on the common path; a match inside a string just takes the exact path.
  const call = /\d[.eE]/.test(payload) ? JSON.parse(payload, exactNumber) : JSON.parse(payload);
  if (!Array.isArray(call)) throw invalid();
  if (call[0] === 'batch') {
    const writes = call[1];
    if (call.length !== 2 || !Array.isArray(writes) || !writes.length || writes.length > 16) throw invalid();
    for (const pair of writes) {
      if (!Array.isArray(pair) || pair.length !== 2) throw invalid();
      validateBindings(pair[1]);
    }
  } else {
    if (call.length !== 3 || (call[0] !== 'query' && call[0] !== 'execute')) throw invalid();
    validateBindings(call[2]);
  }
  return call;
}

function validateBindings(params) {
  if (!Array.isArray(params) || params.length > 64) throw invalid();
  for (const value of params) {
    if (value !== null && !Number.isSafeInteger(value) &&
        !(typeof value === 'string' && value.isWellFormed() && !value.includes('\0'))) throw invalid();
  }
}

// Both drivers stream positional rows. Define own properties (even __proto__)
// once per result, then overwrite every slot before serializing each row.
export function rowEncoder(fields, decode) {
  const row = Object.fromEntries(fields.map(({name}) => [name, null]));
  if (Object.keys(row).length !== fields.length) throw invalid();
  let text = '[', count = 0, bytes = 2;
  return {
    add(values) {
      if (count === maxRows || values.length !== fields.length) throw invalid();
      for (let i = 0; i < fields.length; i++) {
        const value = decode ? decode(fields[i].dataTypeID, values[i]) : values[i];
        if (typeof value === 'string') {
          if (value.length > maxBytes - bytes) throw invalid();
        } else if (value !== null && !Number.isFinite(value)) throw invalid();
        row[fields[i].name] = value;
      }
      const encoded = JSON.stringify(row);
      bytes += Buffer.byteLength(encoded) + (count ? 1 : 0);
      if (bytes > maxBytes) throw invalid();
      if (count++) text += ',';
      text += encoded;
    },
    result() { return text + ']'; },
  };
}

export function changes(count) {
  if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) throw invalid();
  return String(count);
}
