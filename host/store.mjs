import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const applicationId = 0x48756d31; // Hum1
const maxBytes = 65536;
const schema = `CREATE TABLE hum_state (
  id INTEGER PRIMARY KEY,
  snapshot TEXT,
  CHECK ((id = 0 AND snapshot IS NULL) OR (id = 1 AND snapshot IS NOT NULL))
) STRICT`;
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function invalidSnapshot() { return new Error('Invalid Hum snapshot'); }
function invalidStore() { return new Error('Invalid Hum database'); }

function validate(snapshot) {
  if (typeof snapshot !== 'string' || !snapshot.length || snapshot.length > maxBytes ||
      Buffer.byteLength(snapshot) > maxBytes || !snapshot.isWellFormed() || /[\0\t\r\n]/.test(snapshot)) {
    throw invalidSnapshot();
  }
  if (snapshot.includes(' ')) {
    let quoted = false;
    for (let i = 0; i < snapshot.length; i++) {
      const ch = snapshot[i];
      if (ch === '"') quoted = !quoted;
      else if (quoted && ch === '\\') i++;
      else if (!quoted && ch === ' ') throw invalidSnapshot();
    }
  }
  // Parse only for syntax: reserializing could round large integers or change escape spellings.
  try { JSON.parse(snapshot); } catch { throw invalidSnapshot(); }
}

function begin(db) {
  // Exclusive locking mode retains the lock between commits.
  db.exec(`PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;
    PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`);
}

function initialize(db) {
  db.exec(`PRAGMA application_id=${applicationId}; ${schema}; INSERT INTO hum_state VALUES (0, NULL); COMMIT`);
}

// Never open and close an existing file outside SQLite: on POSIX, even a
// second descriptor can release this process's locks on the first connection.
function ensureFile(path) {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const stat = file => lstatSync(file, {throwIfNoEntry: false});
  const existing = stat(path);
  if (stat(`${path}-wal`) || stat(`${path}-shm`)) throw invalidStore();
  if (existing) {
    if (!existing.isFile() || existing.size < 100) throw invalidStore();
    return;
  }
  if (stat(`${path}-journal`)) throw invalidStore();

  // Publish only a committed database. link is atomic and cannot overwrite a
  // competing creator. A crash before publication leaves just a private temp dir.
  const dir = mkdtempSync(`${path}.init-`);
  const temp = resolve(dir, 'state');
  try {
    closeSync(openSync(temp, 'wx', 0o600));
    const db = new DatabaseSync(temp);
    try { begin(db); initialize(db); } finally { db.close(); }
    linkSync(temp, path);
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

function readSnapshot(db) {
  // Read bounded raw bytes, not SQLite's replacement-decoded JavaScript TEXT.
  const rows = db.prepare(`SELECT id, typeof(snapshot) AS kind,
    CASE WHEN octet_length(snapshot) BETWEEN 1 AND ${maxBytes} THEN CAST(snapshot AS BLOB) END AS bytes
    FROM hum_state LIMIT 2`).all();
  if (rows.length !== 1) throw invalidStore();
  const [{id, kind, bytes}] = rows;
  if (id === 0 && kind === 'null') return undefined;
  if (id !== 1 || kind !== 'text' || bytes === null) throw invalidStore();
  const snapshot = utf8.decode(bytes);
  validate(snapshot);
  return snapshot;
}

export function openStore(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw invalidStore();
  const memory = path === ':memory:';
  if (!memory) path = resolve(path); // Treat URI-like names as ordinary filesystem paths.
  let db;
  try {
    if (!memory) ensureFile(path);
    db = new DatabaseSync(path);
    begin(db);
    let snapshot;
    if (memory) initialize(db);
    else {
      const marker = db.prepare('PRAGMA application_id').get().application_id;
      const objects = db.prepare('SELECT sql FROM sqlite_schema LIMIT 2').all();
      if (marker !== applicationId || objects.length !== 1 || objects[0].sql !== schema ||
          db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
          db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw invalidStore();
      snapshot = readSnapshot(db);
      db.exec('COMMIT');
    }
    const update = db.prepare('UPDATE hum_state SET id=1, snapshot=?');
    return {
      load() {
        if (!db) throw new Error('Hum database is closed');
        return snapshot;
      },
      save(next) {
        validate(next);
        update.run(next); // One autocommit transaction; publish only after it returns.
        snapshot = next;
      },
      close() {
        db.close();
        db = undefined;
        snapshot = undefined;
      },
    };
  } catch (error) {
    db?.close(); // Also rolls back an incomplete initialization and releases the lock.
    if (error.errcode === 5 || error.errcode === 6) throw new Error('Hum database is busy');
    throw invalidStore(); // No filesystem paths, schema SQL or snapshot fragments in diagnostics.
  }
}
