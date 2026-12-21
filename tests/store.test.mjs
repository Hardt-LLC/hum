import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../host/store.mjs';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-store-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function sqlite(path, action) {
  const db = new DatabaseSync(path);
  try { action(db); } finally { db.close(); }
}

function child(path, code) {
  const module = new URL('../host/store.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {openStore} from ${JSON.stringify(module)}; const path = process.argv[1]; ${code}`, path],
  {encoding: 'utf8', timeout: 5000});
  if (result.error) throw result.error;
  return result;
}

test('reopen retains the exact last committed snapshot in a private database', t => {
  const dir = join(workspace(t), 'private');
  const path = join(dir, 'state', 'board.sqlite');
  const snapshot = String.raw`{"id":9007199254740993,"source":"snow 雪 \" \\ \t","ratio":1.00e+12}`;
  let store = openStore(path);
  try {
    assert.equal(store.load(), undefined);
    store.save('null');
    assert.equal(store.load(), 'null');
    store.save(snapshot);
  } finally { store.close(); }
  if (process.platform !== 'win32') {
    for (const entry of [dir, join(dir, 'state'), path]) assert.equal(statSync(entry).mode & 0o077, 0);
  }
  store = openStore(path);
  try { assert.equal(store.load(), snapshot); } finally { store.close(); }
});

test('exclusive ownership lasts across commits and failed opens in the same process', t => {
  const path = join(workspace(t), 'state.db');
  const store = openStore(path);
  try {
    assert.throws(() => openStore(path));
    const attempt = `try { openStore(path).close(); process.exitCode = 10; } catch { process.exitCode = 11; }`;
    assert.equal(child(path, attempt).status, 11);
    store.save('1');
    assert.throws(() => openStore(path));
    assert.equal(child(path, attempt).status, 11);
  } finally { store.close(); }
  const result = child(path, `const store = openStore(path); store.save('2'); process.kill(process.pid, 'SIGKILL');`);
  assert.ok(result.signal === 'SIGKILL' || (process.platform === 'win32' && result.status !== 0));
  const next = openStore(path);
  try { assert.equal(next.load(), '2'); } finally { next.close(); }
});

test('a rename at the native read/write open cannot recreate a missing database', t => {
  const path = join(workspace(t), 'state #%.db');
  const store = openStore(path), expected = store.file;
  store.close();
  const result = child(path, `
    const {default:fs} = await import('node:fs');
    const stat = fs.lstatSync;
    let moved = false;
    // SQLite must not create a file just because the host observed it a moment ago.
    fs.lstatSync = (name, options) => {
      const entry = stat(name, options);
      if (!moved && name === path) { fs.renameSync(path, path + '.saved'); moved = true; }
      return entry;
    };
    (await import('node:module')).syncBuiltinESMExports();
    try { openStore(path, ${JSON.stringify(expected)}).close(); process.exitCode = 10; } catch {}
  `);
  assert.equal(result.status, 0, result.stderr);
  // Legacy Node refuses a replacement before calling SQLite at all.
  assert.notEqual(existsSync(path), existsSync(path + '.saved'));
});

test('an interrupted first transaction cannot leave an empty database at the public path', t => {
  const path = join(workspace(t), 'board.db');
  const result = child(path, `
    const {DatabaseSync} = await import('node:sqlite');
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      const value = exec.call(this, sql);
      if (this.isTransaction || /BEGIN/i.test(sql)) process.kill(process.pid, 'SIGKILL');
      return value;
    };
    openStore(path);
  `);
  assert.equal(result.signal, 'SIGKILL');
  const store = openStore(path);
  try { store.save('42'); } finally { store.close(); }
  const next = openStore(path);
  try { assert.equal(next.load(), '42'); } finally { next.close(); }
});

test('memory stores are independent and enforce the UTF-8 wire boundary before saving', () => {
  const store = openStore(':memory:');
  const other = openStore(':memory:');
  const limit = `"${'é'.repeat(32767)}"`;
  try {
    store.save(limit);
    assert.equal(other.load(), undefined);
    for (const bad of [null, '', ' ', '{}x', '[\n1]', '[\r1]', '[\t1]', '"\0"', '"\ud800"', '[1, 2]', `${limit.slice(0, -1)}x"`]) {
      assert.throws(() => store.save(bad));
      assert.equal(store.load(), limit);
    }
  } finally { other.close(); store.close(); }
});

test('foreign, truncated, empty and unmarked SQLite files are left unchanged', t => {
  const dir = workspace(t);
  const path = join(dir, 'foreign.db');
  const rejectUnchanged = () => {
    const before = readFileSync(path);
    assert.throws(() => openStore(path));
    assert.deepEqual(readFileSync(path), before);
  };
  for (const content of ['', 'SQLite format 3\0', 'private contents']) {
    writeFileSync(path, content);
    rejectUnchanged();
  }
  rmSync(path);
  const journal = `${path}-journal`;
  writeFileSync(journal, 'unrelated journal');
  assert.throws(() => openStore(path));
  assert.equal(readFileSync(journal, 'utf8'), 'unrelated journal');
  assert.throws(() => statSync(path), {code: 'ENOENT'});
  rmSync(journal);
  sqlite(path, db => db.exec('CREATE TABLE other(value TEXT); INSERT INTO other VALUES (\'keep\')'));
  rejectUnchanged();
  sqlite(path, db => db.exec('DROP TABLE other'));
  rejectUnchanged();
});

test('database corruption is never mistaken for an uninitialized store', t => {
  const dir = workspace(t);
  const damage = [
    'DROP TABLE hum_state',
    'ALTER TABLE hum_state ADD COLUMN other TEXT',
    'CREATE TRIGGER unexpected AFTER UPDATE ON hum_state BEGIN DELETE FROM hum_state; END',
    'DELETE FROM hum_state',
    "UPDATE hum_state SET snapshot = 'not JSON'",
    "UPDATE hum_state SET snapshot = '[1' || char(10) || ']'",
    "UPDATE hum_state SET snapshot = CAST(x'22ff22' AS TEXT)",
    "UPDATE hum_state SET snapshot = CAST(zeroblob(65537) AS TEXT)",
  ];
  for (const [i, sql] of damage.entries()) {
    const path = join(dir, `${i}.db`);
    const store = openStore(path);
    try { store.save('1'); } finally { store.close(); }
    sqlite(path, db => db.exec(sql));
    const before = readFileSync(path);
    assert.throws(() => openStore(path));
    assert.deepEqual(readFileSync(path), before);
  }
});
