import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSql } from '../host/sql.mjs';
import { migrationStatus } from '../host/database.mjs';

const schema = [{id: 'notes', sql: 'CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT UNIQUE) STRICT'}];
const call = (db, op, sql, params = []) => JSON.parse(db.request(JSON.stringify([op, sql, params])));
const insert = (db, body) => call(db, 'execute', 'INSERT INTO notes(body) VALUES (?)', [body]);
const rows = db => call(db, 'query', 'SELECT body FROM notes ORDER BY id');
function pathFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-sql-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return join(dir, 'private', 'ledger.sqlite');
}

test('64-bit additions upgrade STRICT tables and retain the original migration ledger', t => {
  const path = pathFor(t);
  const db = openSql(path, schema);
  db.begin(false);
  assert.equal(insert(db, 'original'), 1);
  assert.equal(db.finish(true), true);
  db.close();
  const upgraded = [...schema, {id:'rank', sql:'ALTER TABLE notes ADD COLUMN rank BIGINT NOT NULL DEFAULT -9007199254740991'},
    {id:'parent', sql:'ALTER TABLE notes ADD COLUMN parent BIGINT'}];
  for (let i = 0; i < 2; i++) {
    const next = openSql(path, upgraded);
    try {
      next.begin(true);
      assert.deepEqual(call(next, 'query', 'SELECT rank,parent FROM notes'), [{rank:-9007199254740991, parent:null}]);
      assert.equal(next.finish(true), true);
    } finally { next.close(); }
  }
});

test('bound values keep their SQLite types and exact Unicode contents after restart', t => {
  const path = pathFor(t);
  const memo = "Ben's note; SELECT 2 — 雪\n\t";
  let db = openSql(path, schema);
  try {
    db.begin(false);
    assert.equal(insert(db, memo), 1);
    assert.equal(db.finish(true), true);
    db.begin(false);
    assert.equal(insert(db, 'uncommitted'), 1);
  } finally { db.close(); }
  db = openSql(path, [...schema, {id:'lookup', sql:'CREATE INDEX by_body ON notes(body)'}]);
  try {
    db.begin(true);
    assert.deepEqual(rows(db), [{body:memo}]);
    assert.deepEqual(call(db, 'query', 'SELECT typeof(?) AS kind, ? AS n, ? AS missing', [7, -3, null]),
      [{kind:'integer', n:-3, missing:null}]);
    assert.equal(db.finish(true), true);
  } finally { db.close(); }
});

test('row buffers preserve special names and charge separators, escapes and UTF-8 against the wire limit', () => {
  const db = openSql(':memory:', []);
  const sql = "SELECT ? || printf('%0*d', ?, 0) AS __proto__, 1 AS toJSON UNION ALL SELECT NULL, 2";
  const expected = value => [{['__proto__']: value, toJSON: 1}, {['__proto__']: null, toJSON: 2}];
  const prefix = '雪\n"';
  const width = 65536 - Buffer.byteLength(JSON.stringify(expected(prefix)));
  try {
    for (const n of [width, width + 1, 1]) {
      db.begin(true);
      const fits = n <= width;
      assert.deepEqual(call(db, 'query', sql, [prefix, n]), fits ? expected(prefix + '0'.repeat(n)) : null);
      assert.equal(db.finish(true), fits);
    }
    db.begin(true);
    assert.equal(call(db, 'query', 'SELECT 1 AS id, 2 AS id WHERE 0'), null);
    assert.equal(db.finish(true), false);
  } finally { db.close(); }
});

test('SQL values survive embedded NULs and reserved names are not a substring filter', () => {
  const db = openSql(':memory:', [
    {id: 'archive', sql: 'CREATE TABLE hum_migrations_archive(body TEXT)'},
    {id: 'seed', sql: "INSERT INTO hum_migrations_archive VALUES ('sqlite_schema')"},
  ]);
  try {
    db.begin(true);
    assert.deepEqual(call(db, 'query', "SELECT body, 'left' || char(0) || 'right' AS value, 'WITH' AS word FROM hum_migrations_archive"),
      [{body: 'sqlite_schema', value: 'left\0right', word: 'WITH'}]);
    assert.equal(db.finish(true), true);
  } finally { db.close(); }
});

test('migration history is append-only; a failed batch leaves neither data nor history behind', t => {
  const path = pathFor(t);
  openSql(path, schema).close();
  const added = {id:'sample', sql:"INSERT INTO notes(body) VALUES ('once')"};
  for (const migrations of [[], [{...schema[0], sql:'CREATE TABLE notes(id)'}], [...schema, schema[0]],
    [...schema, added, {id:'invalid', sql:'CREATE INDEX broken ON absent(x)'}],
    [...schema, added, {id:'escape', sql:'COMMIT'}], [...schema, added, {id:'tail', sql:'CREATE TABLE b(x); COMMIT'}],
    [...schema, {id:'temporary', sql:"CREATE TABLE 'temp'.vanishes(x)"}]]) {
    assert.throws(() => openSql(path, migrations));
  }
  const db = openSql(path, [...schema, added]);
  try {
    db.begin(true); assert.deepEqual(rows(db), [{body:'once'}]); assert.equal(db.finish(true), true);
  } finally { db.close(); }
});

test('inspecting migrations never creates a database or applies a pending suffix', async t => {
  const path = pathFor(t);
  const steps = [...schema, {id:'seed', sql:"INSERT INTO notes(body) VALUES ('pending')"}];
  assert.equal(await migrationStatus(path, steps), 0);
  assert.equal(existsSync(dirname(path)), false);
  openSql(path, schema).close();
  assert.equal(await migrationStatus(path, steps), 1);
  await assert.rejects(migrationStatus(path, []));
  await assert.rejects(migrationStatus(path, [{...schema[0], sql: schema[0].sql + ' '}]));
  const db = openSql(path, schema);
  try { db.begin(true); assert.deepEqual(rows(db), []); db.finish(true); }
  finally { db.close(); }
  openSql(path, steps).close();
  assert.equal(await migrationStatus(path, steps), 2);
});

test('inspection refuses a cleanly closed WAL database without creating sidecars', async t => {
  const path = pathFor(t);
  openSql(path, schema).close();
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
  db.close();
  await assert.rejects(migrationStatus(path, schema));
  assert.equal(existsSync(path + '-wal'), false);
  assert.equal(existsSync(path + '-shm'), false);
});

test('a broken seed never publishes an incomplete new database', t => {
  const path = pathFor(t);
  const seed = {id:'seed', sql:"INSERT INTO notes(body) VALUES ('once')"};
  assert.throws(() => openSql(path, [...schema, seed, {...seed, id:'duplicate-value'}]));
  assert.equal(existsSync(path), false);
  const db = openSql(path, [...schema, seed]);
  try { db.begin(true); assert.deepEqual(rows(db), [{body:'once'}]); assert.equal(db.finish(true), true); }
  finally { db.close(); }
});

test('foreign databases are left intact', t => {
  const path = join(mkdtempSync(join(tmpdir(), 'hum-unowned-')), 'data');
  t.after(() => rmSync(dirname(path), {recursive:true, force:true}));
  const original = new DatabaseSync(path);
  original.exec('CREATE TABLE customers(id); INSERT INTO customers VALUES (17)'); original.close();
  assert.throws(() => openSql(path, schema));
  const check = new DatabaseSync(path);
  try { assert.deepEqual({...check.prepare('SELECT id FROM customers').get()}, {id:17}); }
  finally { check.close(); }
});

test('a batch returns ordered counts and charges every write to the transaction', t => {
  const db = openSql(':memory:', schema);
  t.after(() => db.close());
  const add = ['INSERT INTO notes(body) VALUES (?)', ['first']];
  const remove = ['DELETE FROM notes WHERE body = ?', ['absent']];
  const batch = statements => JSON.parse(db.request(JSON.stringify(['batch', statements])));
  db.begin(false);
  assert.deepEqual(batch([add, remove, ['UPDATE notes SET body = ?', ['雪']]]), [1, 0, 1]);
  assert.deepEqual(rows(db), [{body: '雪'}]);
  assert.equal(db.finish(true), true);
  for (const inputs of [[], Array(17).fill(remove), [add, add], [remove, ['SELECT 1', []]],
    [add, [remove[0], [false]]], [add, [remove[0], []]], [remove, ['DELETE FROM notes', Array(65).fill(1)]],
    [add, ['DELETE FROM notes; COMMIT', []]], [remove, ['DELETE FROM notes WHERE body = ?', ['x'.repeat(65500)]]]]) {
    db.begin(false);
    assert.equal(insert(db, 'rollback'), 1);
    assert.equal(batch(inputs), null);
    assert.equal(db.finish(true), false);
  }
  db.begin(true);
  assert.equal(batch([add]), null);
  assert.equal(db.finish(true), false);
  db.begin(false);
  for (let i = 0; i < 8; i++) assert.deepEqual(batch(Array(16).fill(remove)), Array(16).fill(0));
  assert.equal(insert(db, 'over budget'), null);
  assert.equal(db.finish(true), false);
  db.begin(true);
  assert.deepEqual(rows(db), [{body: '雪'}]);
  assert.equal(db.finish(true), true);
});

test('failed or refused requests discard earlier writes even if the handler ignores the error', () => {
  const db = openSql(':memory:', schema);
  try {
    const bad = [
      () => insert(db, 'first'), () => call(db, 'execute', 'COMMIT'),
      () => call(db, 'execute', 'DELETE FROM notes; SELECT 1'),
      () => call(db, 'query', 'SELECT ?', []), () => call(db, 'query', 'SELECT ?1', [1]),
      () => call(db, 'query', 'SELECT ?', [{}]), () => db.request('["query","SELECT ?",[9007199254740991.1]]'),
      () => db.request('["query","SELECT ?",[1e0]]'), () => db.request('["query","SELECT ?",[1.0000]]'),
      () => db.request('["query","SELECT ?",[9007199254740992]]'),
      () => call(db, 'query', 'SELECT 9007199254740993 AS n'), () => call(db, 'query', "SELECT x'00' AS bytes"),
      () => call(db, 'execute', "DELETE FROM 'hum_migrations'"),
      () => call(db, 'query', "SELECT * FROM main.'sQLite_schema'"),
      () => call(db, 'query', 'SELECT 1 AS key, 2 AS key'),
      () => call(db, 'query', 'SELECT (WITH t AS (SELECT 1) SELECT * FROM t)'),
      () => call(db, 'execute', "INSERT INTO notes(body) WITH t AS (SELECT 'b') SELECT * FROM t"),
      () => call(db, 'query', "SELECT printf('%070000d', 1) AS value"),
      () => call(db, 'query', 'SELECT a.rowid FROM json_each(?) a', [JSON.stringify(Array(257).fill(0))]),
      () => db.request('not JSON'), () => db.request(' '.repeat(65537)),
    ];
    for (const reject of bad) {
      db.begin(false); assert.equal(insert(db, 'first'), 1);
      const refused = reject(); assert.ok(refused === null || refused === 'null');
      assert.equal(insert(db, 'later'), null);
      assert.equal(db.finish(true), false);
    }
    db.begin(false); assert.equal(insert(db, 'declined'), 1); assert.equal(db.finish(false), false);
    db.begin(true); assert.equal(insert(db, 'read-only'), null); assert.equal(db.finish(true), false);
    db.begin(true); assert.deepEqual(rows(db), []); assert.equal(db.finish(true), true);
  } finally { db.close(); }
});

test('reused statements cannot inherit bindings, bypass read-only mode or reuse stale rows', () => {
  const db = openSql(':memory:', schema);
  const select = 'SELECT body FROM notes WHERE body = ?';
  try {
    db.begin(false);
    assert.equal(insert(db, 'original'), 1);
    assert.deepEqual(call(db, 'query', select, ['original']), [{body: 'original'}]);
    assert.equal(db.finish(true), true);
    for (const reject of [() => call(db, 'query', select), () => call(db, 'query', select, ['original', null]),
      () => call(db, 'execute', select, ['original']), () => call(db, 'query', 'INSERT INTO notes(body) VALUES (?)', ['new']),
      () => insert(db, 'read-only')]) {
      db.begin(true);
      assert.equal(reject(), null);
      assert.equal(db.finish(true), false);
    }
    db.begin(false);
    assert.equal(insert(db, 'new'), 1);
    assert.deepEqual(call(db, 'query', select, ['new']), [{body: 'new'}]);
    assert.equal(db.finish(false), false);
    db.begin(true);
    assert.deepEqual(call(db, 'query', select, ['new']), []);
    assert.deepEqual(rows(db), [{body: 'original'}]);
    assert.equal(db.finish(true), true);
  } finally { db.close(); }
});

test('deferred constraint failure at commit is surfaced, not acknowledged or persisted', t => {
  const path = pathFor(t);
  const migrations = [...schema, {id:'links', sql:'CREATE TABLE links(n INTEGER REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED)'}];
  const db = openSql(path, migrations);
  try {
    db.begin(false); assert.equal(call(db, 'execute', 'INSERT INTO links VALUES (?)', [99]), 1);
    assert.throws(() => db.finish(true));
  } finally { db.close(); }
  const next = openSql(path, migrations);
  try { next.begin(true); assert.deepEqual(call(next, 'query', 'SELECT n FROM links'), []); next.finish(true); }
  finally { next.close(); }
});

test('compiled ledger debits once, rolls back overspending, and retains its balance across a restart', async t => {
  const {serve} = await import('./serve.mjs');
  const database = pathFor(t);
  const post = (base, body) => fetch(`${base}/entries`, {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
  });
  const entry = {memo:"Office paper; John's order", cents:750};
  await t.test('write and reject', async t => {
    const base = await serve(t, 'ledger', undefined, {database});
    const created = await post(base, entry);
    assert.equal(created.status, 201); assert.deepEqual(await created.json(), {id:1, ...entry});
    assert.equal((await post(base, {memo:'too much', cents:9500})).status, 409);
    assert.equal((await post(base, {memo:'wrong type', cents:'1'})).status, 422);
    const head = await fetch(`${base}/entries`, {method:'HEAD'});
    assert.equal(head.status, 200); assert.equal(await head.text(), '');
  });
  await t.test('reopen and spend the exact remainder', async t => {
    const base = await serve(t, 'ledger', undefined, {database});
    assert.deepEqual(await (await fetch(`${base}/entries`)).json(), [{id:1, ...entry}]);
    const last = {memo:'Equipment', cents:9250};
    const created = await post(base, last);
    assert.equal(created.status, 201); assert.deepEqual(await created.json(), {id:2, ...last});
    assert.equal((await post(base, {memo:'one more', cents:1})).status, 409);
  });
});
