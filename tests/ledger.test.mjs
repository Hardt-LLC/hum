import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSql } from '../host/sql.mjs';
import { serve } from './serve.mjs';

// Upgrade a spent balance from the original SQLite ledger, not today's schema.
const original = [
  ['entries', 'CREATE TABLE entries(id INTEGER PRIMARY KEY, memo TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents > 0)) STRICT'],
  ['budget', 'CREATE TABLE budget(id INTEGER PRIMARY KEY CHECK(id = 1), remaining INTEGER NOT NULL CHECK(remaining >= 0)) STRICT'],
  ['opening-balance', 'INSERT INTO budget(id,remaining) VALUES (1,10000)'],
].map(([id, sql]) => ({id, sql}));

const post = (base, path, data) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
async function get(base, path) {
  const response = await fetch(base + path);
  assert.equal(response.status, 200);
  return response.json();
}
const refund = (base, outstanding, remaining, cents) => post(base, '/entries/1/refunds', {outstanding, remaining, cents});

test('refunds conserve the balance and consume the quoted expense only once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hum-ledger-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const database = join(dir, 'expenses.db');
  const previous = openSql(database, original);
  try {
    previous.begin(false);
    assert.equal(previous.request(JSON.stringify(['execute', 'INSERT INTO entries(memo,cents) VALUES (?,?)', ['Paper', 3200]])), '1');
    assert.equal(previous.request(JSON.stringify(['execute', 'UPDATE budget SET remaining = ?', [6800]])), '1');
    assert.equal(previous.finish(true), true);
  } finally { previous.close(); }
  const originalEntry = {id: 1, memo: 'Paper', cents: 3200};
  await t.test('roll back a stale budget and race two refunds of the same quote', async t => {
    const base = await serve(t, 'ledger', undefined, {database});
    const quote = () => get(base, '/entries/1');
    assert.deepEqual(await quote(), {...originalEntry, outstanding: 3200, remaining: 6800});
    assert.equal((await fetch(base + '/entries/2')).status, 404);
    assert.equal((await fetch(base + '/entries/01')).status, 400);
    assert.equal((await post(base, '/entries', {memo: 'Equipment', cents: 4000})).status, 201);
    assert.equal((await refund(base, 3200, 6800, 1600)).status, 409);
    assert.deepEqual(await quote(), {...originalEntry, outstanding: 3200, remaining: 2800});
    for (const bad of [0, -1, '1', 4294967296]) assert.equal((await refund(base, 3200, 2800, bad)).status, 422);
    assert.equal((await refund(base, 3200, 2800, 3201)).status, 409);
    const twins = await Promise.all([refund(base, 3200, 2800, 1600), refund(base, 3200, 2800, 1600)]);
    assert.deepEqual(twins.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual(await twins.find(r => r.ok).json(), {outstanding: 1600, remaining: 4400});
    // Restore the original budget quote: its balance alone cannot detect replay.
    assert.equal((await post(base, '/entries', {memo: 'Travel', cents: 1600})).status, 201);
    assert.equal((await refund(base, 3200, 2800, 1600)).status, 409);
    assert.deepEqual(await quote(), {...originalEntry, outstanding: 1600, remaining: 2800});
  });
  await t.test('reopen, refund the exact remainder and spend the restored balance', async t => {
    const base = await serve(t, 'ledger', undefined, {database});
    assert.equal((await refund(base, 3200, 2800, 1600)).status, 409);
    const final = await refund(base, 1600, 2800, 1600);
    assert.equal(final.status, 200);
    assert.deepEqual(await final.json(), {outstanding: 0, remaining: 4400});
    assert.equal((await refund(base, 0, 4400, 1)).status, 409);
    assert.equal((await post(base, '/entries', {memo: 'Supplies', cents: 4400})).status, 201);
    assert.equal((await post(base, '/entries', {memo: 'Overdraft', cents: 1})).status, 409);
    assert.deepEqual(await get(base, '/entries/1'), {...originalEntry, outstanding: 0, remaining: 0});
    assert.deepEqual(await get(base, '/entries'), [
      {id: 4, memo: 'Supplies', cents: 4400}, {id: 3, memo: 'Travel', cents: 1600},
      {id: 2, memo: 'Equipment', cents: 4000}, originalEntry,
    ]);
  });
});
