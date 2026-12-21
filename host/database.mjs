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

export async function openDatabase(database, steps, disconnect, expectedFile) {
  if (postgres(database)) {
    const {openPostgres} = await import('./postgres.mjs');
    return openPostgres(database, steps, disconnect);
  }
  const {openSql} = await import('./sql.mjs');
  return openSql(database, steps, expectedFile);
}

export async function migrationStatus(database, steps) {
  try {
    migrationsValid(steps);
    const driver = postgres(database) ? await import('./postgres.mjs') : await import('./sql.mjs');
    return await driver.appliedMigrations(database, steps);
  } catch {
    throw new Error('Could not inspect SQL migration history');
  }
}

// A prefix is the only compatible history. IDs alone cannot detect edited SQL.
export function appliedPrefix(rows, steps) {
  let next = 0;
  for (const row of rows) {
    if (row.step !== next + 1 || !steps[next] || steps[next].id !== row.id || steps[next].sql !== row.sql) throw invalid();
    next++;
  }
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

export function migrationsValid(steps) {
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
