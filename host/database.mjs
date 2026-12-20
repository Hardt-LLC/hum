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

export async function openDatabase(database, steps, disconnect) {
  if (postgres(database)) {
    const {openPostgres} = await import('./postgres.mjs');
    return openPostgres(database, steps, disconnect);
  }
  const {openSql} = await import('./sql.mjs');
  return openSql(database, steps);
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
  if (!Array.isArray(call) || call.length !== 3 || !['query','execute'].includes(call[0]) ||
      !Array.isArray(call[2]) || call[2].length > 64) throw invalid();
  for (const value of call[2]) {
    if (value !== null && !Number.isSafeInteger(value) &&
        !(typeof value === 'string' && value.isWellFormed() && !value.includes('\0'))) throw invalid();
  }
  return call;
}

export function rowEncoder() {
  const rows = [];
  let bytes = 2;
  return {
    add(row) {
      if (rows.length === maxRows) throw invalid();
      for (const value of Object.values(row)) {
        if (typeof value === 'string') {
          if (value.length > maxBytes - bytes) throw invalid();
        } else if (value !== null && !(typeof value === 'number' && Number.isFinite(value))) throw invalid();
      }
      const encoded = JSON.stringify(row);
      bytes += Buffer.byteLength(encoded) + (rows.length ? 1 : 0);
      if (bytes > maxBytes) throw invalid();
      rows.push(encoded);
    },
    result() { return `[${rows.join(',')}]`; },
  };
}

export function changes(count) {
  if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) throw invalid();
  return String(count);
}
