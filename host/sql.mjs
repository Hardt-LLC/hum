import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as sqlite from 'node:sqlite';

const {DatabaseSync, constants} = sqlite;

const maxBytes = 65536;
const appId = 0x48756d33; // Hum3, deliberately incompatible with snapshot databases.
const ledger = 'CREATE TABLE hum_migrations (step INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sql TEXT NOT NULL) STRICT';
const invalid = () => new Error('Invalid SQL operation');
const verbs = {query: /^SELECT\b/i, execute: /^(?:INSERT|DELETE|UPDATE)\b/i,
  migrate: /^(?:CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX)|INSERT|UPDATE|DELETE)\b/i};

// A deliberately small static-SQL dialect, not a general script splitter. Only
// string literals can quote text; no comments, quoted names or numbered/named
// placeholders. SQLite itself must also report that it prepared the whole input.
function statement(db, mode, sql, count) {
  if (typeof sql !== 'string' || sql.length > 8192 || Buffer.byteLength(sql) > 8192 ||
      !sql.isWellFormed() || sql.includes('\0')) throw invalid();
  const source = sql.trim();
  // SQLite also accepts 'temp' as a schema identifier in name position.
  const tokens = source.replace(/'(?:[^']|'')*'/g, literal => /^'temp'$/i.test(literal) ? 'temp' : '#');
  if (!verbs[mode].test(tokens) || /['"`\[\]:@$]|--|\/\*|;(?=.)|\?\d|\b(?:ROLLBACK|WITH)\b|\btemp\s*\./is.test(tokens) ||
      (tokens.match(/\?/g)?.length ?? 0) !== count || (mode !== 'query' && /\bRETURNING\b/i.test(tokens))) throw invalid();
  const stmt = db.prepare(source);
  if (stmt.sourceSQL.trim() !== source) throw invalid();
  if (mode === 'query') {
    const names = stmt.columns().map(column => column.name);
    if (new Set(names).size !== names.length) throw invalid();
  }
  return stmt;
}

function migrationsValid(steps) {
  if (!Array.isArray(steps) || steps.length > 128) throw invalid();
  const seen = new Set();
  let size = 2;
  for (const step of steps) {
    if (!step || typeof step.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || seen.has(step.id) ||
        typeof step.sql !== 'string' || step.sql.length > 8192 || Object.keys(step).length !== 2) throw invalid();
    size += Buffer.byteLength(JSON.stringify(step)) + (seen.size ? 1 : 0);
    if (size > maxBytes) throw invalid();
    seen.add(step.id);
  }
}

// Authorize resolved table names, not substrings of SQL or string values.
// SQLite also accepts single-quoted identifiers in table position.
function authorize(action, first, second) {
  const name = action === constants.SQLITE_ALTER_TABLE || action === constants.SQLITE_CREATE_INDEX ? second : first;
  if (name?.toLowerCase() === 'hum_migrations') return constants.SQLITE_DENY;
  if (action === constants.SQLITE_READ && name === 'sqlite_master') return constants.SQLITE_DENY;
  return constants.SQLITE_OK;
}

function connect(path, fresh, steps) {
  const db = new DatabaseSync(path);
  try {
    // Older node:sqlite releases silently stop at the first NUL in TEXT.
    if (!db.setAuthorizer || db.prepare('SELECT char(65,0,66) AS sample').get().sample !== 'A\0B') {
      throw new Error('SQL routers require Node 24.16+ LTS or 26.1+.', {cause: 'unsupported'});
    }
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    if (fresh) db.exec(`PRAGMA application_id=${appId}; ${ledger}`);
    else if (db.prepare('PRAGMA application_id').get().application_id !== appId ||
             db.prepare("SELECT sql FROM sqlite_schema WHERE name='hum_migrations'").get()?.sql !== ledger ||
             db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw invalid();
    let next = 0;
    for (const row of db.prepare('SELECT step,id,sql FROM hum_migrations ORDER BY step').iterate()) {
      if (row.step !== next + 1 || steps[next]?.id !== row.id || steps[next]?.sql !== row.sql) throw invalid();
      next++;
    }
    const record = db.prepare('INSERT INTO hum_migrations(step,id,sql) VALUES (?,?,?)');
    while (next < steps.length) {
      const {id, sql} = steps[next++];
      // Schema changes require SQLite's own internal catalog reads.
      const ddl = /^(?:CREATE|DROP|ALTER)\b/i.test(sql.trimStart());
      db.setAuthorizer(ddl ? (action, a, b) => a === 'sqlite_master' ? constants.SQLITE_OK : authorize(action, a, b) : authorize);
      statement(db, 'migrate', sql, 0).run();
      db.setAuthorizer(null);
      record.run(next, id, sql);
    }
    db.exec('COMMIT');
    db.setAuthorizer(authorize);
    return db;
  } catch (error) {
    db.close(); // SQLite rolls back pending migrations as a unit.
    throw error;
  }
}

function open(path, steps) {
  migrationsValid(steps);
  if (path === ':memory:') return connect(path, true, steps);
  if (typeof path !== 'string' || !path || path.includes('\0')) throw invalid();
  path = resolve(path);
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  const stat = file => lstatSync(file, {throwIfNoEntry:false});
  if (stat(`${path}-wal`) || stat(`${path}-shm`)) throw invalid();
  const existing = stat(path);
  if (existing) {
    if (!existing.isFile() || existing.size < 100) throw invalid();
  } else {
    if (stat(`${path}-journal`)) throw invalid();
    // Neither partial initialization nor an empty file is visible at path.
    const dir = mkdtempSync(`${path}.init-`);
    const temp = join(dir, 'db');
    try {
      closeSync(openSync(temp, 'wx', 0o600));
      connect(temp, true, steps).close();
      linkSync(temp, path);
    } finally { rmSync(dir, {recursive:true, force:true}); }
  }
  return connect(path, false, steps);
}

function parseCall(payload) {
  if (typeof payload !== 'string' || payload.length > maxBytes || Buffer.byteLength(payload) > maxBytes || /[\r\n]/.test(payload)) throw invalid();
  // Check the original number token before JSON.parse rounding could silently
  // turn fractions or out-of-range integers into someone else's key.
  const call = JSON.parse(payload, (key, value, context) => {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || !/^-?\d+$/.test(context.source))) throw invalid();
    return value;
  });
  if (!Array.isArray(call) || call.length !== 3 || !['query','execute'].includes(call[0]) ||
      !Array.isArray(call[2]) || call[2].length > 64) throw invalid();
  const params = call[2];
  for (let i = 0; i < params.length; i++) {
    const value = params[i];
    if (typeof value === 'number') params[i] = BigInt(value); // SQLite INTEGER, not REAL
    else if (value !== null && !(typeof value === 'string' && value.isWellFormed() && !value.includes('\0'))) throw invalid();
  }
  return call;
}

function query(stmt, params) {
  const rows = [];
  let bytes = 2;
  for (const row of stmt.iterate(...params)) {
    if (rows.length === 256) throw invalid();
    for (const value of Object.values(row)) {
      if (typeof value === 'string') {
        if (value.length > maxBytes - bytes) throw invalid();
      } else if (value !== null && !(typeof value === 'number' && Number.isFinite(value))) throw invalid();
    }
    const encoded = JSON.stringify(row);
    bytes += Buffer.byteLength(encoded) + (rows.length ? 1 : 0);
    if (bytes > maxBytes) throw invalid();
    rows.push(encoded);
  }
  return `[${rows.join(',')}]`;
}

export function openSql(path, migrations) {
  let db;
  try { db = open(path, migrations); }
  catch (err) {
    if (err.cause === 'unsupported') throw err;
    throw new Error('Could not open or migrate SQL database');
  }
  let active = false, readOnly = false, failed = false, calls = 0;
  return {
    begin(read) {
      if (!db || active || typeof read !== 'boolean') throw invalid();
      db.exec(read ? 'PRAGMA query_only=ON; BEGIN' : 'PRAGMA query_only=OFF; BEGIN IMMEDIATE');
      active = true; readOnly = read; failed = false; calls = 0;
    },
    request(payload) {
      if (!active) throw invalid();
      if (failed) return 'null';
      try {
        if (++calls > 128) throw invalid();
        const [mode, sql, params] = parseCall(payload);
        if (readOnly && mode === 'execute') throw invalid();
        const stmt = statement(db, mode, sql, params.length);
        return mode === 'query' ? query(stmt, params) : String(stmt.run(...params).changes);
      } catch {
        failed = true;
        return 'null';
      }
    },
    finish(success) {
      if (!active || typeof success !== 'boolean') throw invalid();
      const commit = success && !failed;
      try { db.exec(commit ? 'COMMIT' : 'ROLLBACK'); }
      catch {
        // A failed commit/rollback is fatal. Closing also rolls back any open transaction.
        db.close(); db = undefined; active = false;
        throw new Error('SQL transaction could not finish');
      }
      active = false;
      return commit;
    },
    close() { db?.close(); db = undefined; active = false; },
  };
}
