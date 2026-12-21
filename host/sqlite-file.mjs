import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const stat = path => lstatSync(path, {bigint:true, throwIfNoEntry:false});
const identity = stat => `${stat.dev}:${stat.ino}`;
const invalid = () => new Error('Invalid SQLite file');
// Older node:sqlite builds pass neither SQLITE_OPEN_URI nor a writable
// existing-only flag. They can still initialize and serve a snapshot normally.
const [major, minor] = process.versions.node.split('.').map(Number);
const safeReopen = major >= 24 || major === 23 && minor >= 10 || major === 22 && minor >= 15;

export function existingFile(path) {
  const file = stat(path);
  if (stat(`${path}-wal`) || stat(`${path}-shm`) ||
      (file ? !file.isFile() || file.size < 100n : stat(`${path}-journal`))) throw invalid();
  return file;
}

function check({path, id}) {
  const file = stat(path);
  if (!file?.isFile() || identity(file) !== id) throw invalid();
}

// Keep the inodes allocated even if unlinked between attempts. Use idle SQLite
// handles, not raw descriptors: closing a raw fd can drop another connection's
// POSIX locks in this process. The pins never query, migrate or create files.
export function pinStorage(files) {
  const handles = [], local = Object.values(files).filter(Boolean);
  const checkFiles = () => { for (const file of local) check(file); };
  const close = () => { for (const db of handles) db.close(); };
  try {
    checkFiles();
    if (!safeReopen) return;
    for (const file of local) handles.push(new DatabaseSync(file.path, {readOnly:true}));
    checkFiles();
    return {files, check:checkFiles, close};
  } catch (cause) { close(); throw cause; }
}

export function openSqliteFile(path, expected, configure) {
  function connect(location, fresh, file) {
    const db = new DatabaseSync(location);
    try {
      if (file) check(file);
      configure(db, fresh);
      return db;
    } catch (cause) { db.close(); throw cause; }
  }
  if (typeof path !== 'string' || !path || path.includes('\0') || expected && !safeReopen) throw invalid();
  if (path === ':memory:') return {db:connect(path, true)};
  path = expected?.path ?? resolve(path);
  let entry = existingFile(path);
  if (!entry) {
    if (expected) throw invalid();
    mkdirSync(dirname(path), {recursive:true, mode:0o700});
    // Publish only a committed database, and never overwrite a competing creator.
    const dir = mkdtempSync(`${path}.init-`), temp = join(dir, 'db');
    try {
      closeSync(openSync(temp, 'wx', 0o600));
      connect(temp, true).close();
      entry = stat(temp);
      linkSync(temp, path);
    } finally { rmSync(dir, {recursive:true, force:true}); }
  }
  const file = {path, id:identity(entry)};
  if (expected && file.id !== expected.id) throw invalid();
  // Even a rename *after* the preceding stat must not create an empty file.
  // Encode the literal filename first; it cannot contribute URI options.
  return {file, db:connect(safeReopen ? pathToFileURL(path).href + '?mode=rw' : path, false, file)};
}
