import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as sqlite from 'node:sqlite';

import { appliedPrefix, changes, invalid, maxCalls, migrationsValid, parseCall, rowEncoder, staticStatement } from './database.mjs';

const {DatabaseSync, constants} = sqlite;
const appId = 0x48756d33; // Hum3, deliberately incompatible with snapshot databases.
const ledger = 'CREATE TABLE hum_migrations (step INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sql TEXT NOT NULL) STRICT';

function statement(db, mode, sql, count) {
  let {source} = staticStatement(mode, sql, count);
  // SQLite INTEGER already stores signed 64-bit values. STRICT tables reject
  // BIGINT. Translate only the additive declaration, never the ledger text.
  if (mode === 'migrate') source = source.replace(/^(ALTER TABLE [a-z_][a-z_0-9]* ADD COLUMN [a-z_][a-z_0-9]* )BIGINT(?= NOT NULL DEFAULT -?\d+$|$)/i, '$1INTEGER');
  const stmt = db.prepare(source);
  if (stmt.sourceSQL.trim() !== source) throw invalid();
  if (mode === 'query') {
    const names = stmt.columns().map(column => column.name);
    if (new Set(names).size !== names.length) throw invalid();
  }
  return stmt;
}

// Authorize resolved table names, not substrings of SQL or string values.
// SQLite also accepts single-quoted identifiers in table position.
function authorize(action, first, second) {
  const name = action === constants.SQLITE_ALTER_TABLE || action === constants.SQLITE_CREATE_INDEX ? second : first;
  if (name?.toLowerCase() === 'hum_migrations') return constants.SQLITE_DENY;
  if (action === constants.SQLITE_READ && name === 'sqlite_master') return constants.SQLITE_DENY;
  return constants.SQLITE_OK;
}

function history(db, steps) {
  if (db.prepare('PRAGMA application_id').get().application_id !== appId ||
      db.prepare("SELECT sql FROM sqlite_schema WHERE name='hum_migrations'").get()?.sql !== ledger ||
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw invalid();
  return appliedPrefix(db.prepare('SELECT step,id,sql FROM hum_migrations ORDER BY step').iterate(), steps);
}

export function appliedMigrations(path, steps) {
  if (!path || path === ':memory:' || path.includes('\0')) throw invalid();
  path = resolve(path);
  if (!existingFile(path)) return 0;
  // Even a read-only SQLite handle can create -wal and -shm on first read.
  // Header offsets 18 and 19 are the write and read format versions.
  const fd = openSync(path, 'r');
  try {
    const format = Buffer.allocUnsafe(2);
    if (readSync(fd, format, 0, 2, 18) !== 2 || format[0] !== 1 || format[1] !== 1) throw invalid();
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path, {readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    return history(db, steps);
  } finally { db.close(); }
}

function connect(path, fresh, steps) {
  const db = new DatabaseSync(path);
  try {
    // Older node:sqlite releases silently stop at the first NUL in TEXT.
    if (!db.setAuthorizer || db.prepare('SELECT char(65,0,66) AS sample').get().sample !== 'A\0B') {
      throw new Error('SQL routers require Node 24.16+ LTS or 26.1+.', {cause: 'unsupported'});
    }
    // SQLite SUM can overflow before later rows cancel. Keep the accumulator
    // exact; reject non-integer inputs and unsafe totals at the typed boundary.
    db.aggregate('hum_sum', {
      directOnly: true, useBigIntArguments: true, start: null,
      step(total, value) {
        if (value === null) return total;
        if (total === false || typeof value !== 'bigint') return false;
        return (total ?? 0n) + value;
      },
      result: total => typeof total === 'bigint' && total >= -9007199254740991n && total <= 9007199254740991n ? total : null,
    });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    if (fresh) db.exec(`PRAGMA application_id=${appId}; ${ledger}`);
    let next = fresh ? 0 : history(db, steps);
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

function existingFile(path) {
  const stat = file => lstatSync(file, {throwIfNoEntry:false});
  if (stat(`${path}-wal`) || stat(`${path}-shm`)) throw invalid();
  const existing = stat(path);
  if (existing ? !existing.isFile() || existing.size < 100 : stat(`${path}-journal`)) throw invalid();
  return !!existing;
}

function open(path, steps) {
  migrationsValid(steps);
  if (path === ':memory:') return connect(path, true, steps);
  if (typeof path !== 'string' || !path || path.includes('\0')) throw invalid();
  path = resolve(path);
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  if (!existingFile(path)) {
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

function query(stmt, params) {
  const rows = rowEncoder();
  for (const row of stmt.iterate(...params)) rows.add(row);
  return rows.result();
}

export function openSql(path, migrations) {
  let db;
  try { db = open(path, migrations); }
  catch (err) {
    if (err.cause === 'unsupported') throw err;
    throw new Error('Could not open or migrate SQL database');
  }
  let active = false, readOnly = false, failed = false, calls = 0;
  // DDL is finished and the authorizer is fixed for the rest of this connection.
  // Check the operation and arity even on hits; bind every slot on every run.
  const prepared = new Map();
  function prepare(mode, sql, count) {
    const cached = prepared.get(sql);
    if (cached) {
      if (cached.mode !== mode || cached.count !== count) throw invalid();
      return cached.stmt;
    }
    const stmt = statement(db, mode, sql, count);
    if (prepared.size < 64) prepared.set(sql, {mode, count, stmt});
    return stmt;
  }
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
        if (++calls > maxCalls) throw invalid();
        const [mode, sql, params] = parseCall(payload);
        if (readOnly && mode === 'execute') throw invalid();
        const stmt = prepare(mode, sql, params.length);
        // Bind integers as SQLite INTEGER rather than REAL.
        for (let i = 0; i < params.length; i++) if (typeof params[i] === 'number') params[i] = BigInt(params[i]);
        return mode === 'query' ? query(stmt, params) : changes(stmt.run(...params).changes);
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
