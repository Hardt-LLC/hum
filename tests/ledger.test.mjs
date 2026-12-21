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
    assert.equal((await post(base, '/reservations/1', {units: 3})).status, 201);
    assert.equal((await post(base, '/reservations/1/confirm', {})).status, 200);
    assert.equal((await post(base, '/payments/1', {authorized: 40})).status, 201);
    assert.equal((await post(base, '/payments/1/captures', {authorized: 40, captured: 0, refunded: 0, cents: 30})).status, 200);
  });
  await t.test('reopen, refund the exact remainder and spend the restored balance', async t => {
    const base = await serve(t, 'ledger', undefined, {database});
    assert.equal((await refund(base, 3200, 2800, 1600)).status, 409);
    assert.equal((await post(base, '/reservations/1/release', {})).status, 409);
    assert.deepEqual(await get(base, '/inventory'), {capacity: 10, available: 7, held: 0, confirmed: 3});
    assert.equal((await post(base, '/payments/1/captures', {authorized: 40, captured: 0, refunded: 0, cents: 30})).status, 409);
    assert.deepEqual(await get(base, '/payments/1'), {id: 1, authorized: 40, captured: 30, refunded: 0, uncaptured: 10, outstanding: 30});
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

test('only one hold can take the last stock, and settlement consumes its permanent ID', async t => {
  const base = await serve(t, 'ledger');
  const inventory = () => get(base, '/inventory');
  const hold = (id, units) => post(base, `/reservations/${id}`, {units});
  const settle = (id, action) => post(base, `/reservations/${id}/${action}`, {});
  assert.equal((await hold(1, 0)).status, 422);
  assert.equal((await settle(1, 'release')).status, 404);
  const competing = await Promise.all([hold(1, 10), hold(2, 10)]);
  assert.deepEqual(competing.map(r => r.status).sort(), [201, 409]);
  const id = competing[0].ok ? 1 : 2;
  const unused = id === 1 ? 2 : 1;
  assert.deepEqual(await get(base, `/reservations/${id}`), {id, units: 10, state: 'held'});
  assert.equal((await fetch(`${base}/reservations/${unused}`)).status, 404);
  assert.deepEqual(await inventory(), {capacity: 10, available: 0, held: 10, confirmed: 0});
  const returns = await Promise.all([settle(id, 'release'), settle(id, 'release')]);
  assert.deepEqual(returns.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await get(base, `/reservations/${id}`), {id, units: 10, state: 'released'});
  assert.equal((await hold(id, 1)).status, 409);
  assert.equal((await hold(unused, 10)).status, 201);
  // The inventory now has ten held units again, but none belong to the released ID.
  assert.equal((await settle(id, 'confirm')).status, 409);
  assert.equal((await settle(id, 'release')).status, 409);
  assert.equal((await settle(unused, 'confirm')).status, 200);
  assert.equal((await settle(unused, 'confirm')).status, 409);
  assert.equal((await settle(unused, 'release')).status, 409);
  assert.deepEqual(await get(base, `/reservations/${unused}`), {id: unused, units: 10, state: 'confirmed'});
  assert.deepEqual(await inventory(), {capacity: 10, available: 0, held: 0, confirmed: 10});
  assert.equal((await hold(3, 1)).status, 409);
});

test('payment quotes bound lifetime captures and refunds, not just the net charge', async t => {
  const base = await serve(t, 'ledger');
  const path = '/payments/8';
  const max = 4294967295;
  const change = (action, captured, refunded, cents, authorized = max) =>
    post(base, `${path}/${action}`, {authorized, captured, refunded, cents});
  assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await post(base, path, {authorized: max + 1})).status, 422);
  assert.equal((await post(base, path, {authorized: max})).status, 201);
  assert.equal((await post(base, path, {authorized: 1})).status, 409);
  assert.equal((await change('captures', 0, 0, 0)).status, 422);
  assert.equal((await change('refunds', 0, 0, 1)).status, 409);
  assert.equal((await change('captures', 0, 0, 1, 1)).status, 409);
  const twins = await Promise.all([change('captures', 0, 0, max - 3), change('captures', 0, 0, max - 3)]);
  assert.deepEqual(twins.map(r => r.status).sort(), [200, 409]);
  assert.equal((await change('refunds', max - 3, 0, max - 3)).status, 200);
  assert.deepEqual(await get(base, path), {id: 8, authorized: max, captured: max - 3, refunded: max - 3, uncaptured: 3, outstanding: 0});
  // Net charge is back to zero. Neither the old quote nor a fresh four-cent capture fits.
  assert.equal((await change('captures', 0, 0, 1)).status, 409);
  assert.equal((await change('captures', max - 3, max - 3, 4)).status, 409);
  assert.equal((await change('captures', max - 3, max - 3, 3)).status, 200);
  assert.equal((await change('refunds', max, max - 3, 4)).status, 409);
  assert.equal((await change('refunds', max, max - 3, 3)).status, 200);
  assert.equal((await change('captures', max, max, 1)).status, 409);
  assert.equal((await change('refunds', max, max, 1)).status, 409);
  assert.deepEqual(await get(base, path), {id: 8, authorized: max, captured: max, refunded: max, uncaptured: 0, outstanding: 0});
});
