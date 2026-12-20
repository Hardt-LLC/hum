import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../host/store.mjs';
import { createServer } from '../host/server.mjs';

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-tasks-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return join(dir, 'board.sqlite');
}

function board(path, readers = 0) {
  return createServer({command: resolve('hum'), args: ['worker', 'examples/server'], database: path, readers});
}

async function listen(server) {
  await server.probe();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, method = 'GET', data) => fetch(base + path, {
    method, redirect: 'manual',
    ...(data !== undefined && {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)}),
  });
}

test('reopening restores updates, deleted IDs stay retired and invalid writes do not advance the sequence', async t => {
  const db = database(t);
  const first = board(db);
  try {
    const request = await listen(first);
    assert.equal((await request('/api/tasks', 'POST', {title: 'Ship\t100%\n雪'})).status, 201);
    assert.equal((await request('/api/tasks/3', 'PATCH', {done: true})).status, 200);
    assert.equal((await request('/api/tasks', 'POST', {title: 'Remove'})).status, 201);
    assert.equal((await request('/api/tasks/4', 'DELETE')).status, 204);
    assert.equal((await request('/api/tasks', 'POST', {title: '  '})).status, 422);
  } finally { await first.drain(); }
  const second = board(db);
  try {
    const request = await listen(second);
    assert.deepEqual(await (await request('/api/tasks/3')).json(), {id: 3, title: 'Ship\t100%\n雪', done: true});
    assert.equal((await request('/api/tasks/4')).status, 404);
    assert.equal((await (await request('/api/tasks', 'POST', {title: 'Next'})).json()).id, 5);
  } finally { await second.drain(); }
});

test('an incompatible snapshot cannot be overwritten by demo data', async t => {
  const db = database(t);
  const bad = '{"version":1,"next_id":1,"tasks":[{"id":2,"title":"saved","done":false}]}';
  const store = openStore(db);
  store.save(bad);
  store.close();
  const server = board(db);
  try { await assert.rejects(server.probe()); }
  finally { await server.drain(); }
  const after = openStore(db);
  try { assert.equal(after.load(), bad); }
  finally { after.close(); }
});

test('parallel reads observe every acknowledged change, including after an overlapping burst', async t => {
  const server = board(database(t), 2);
  try {
    const request = await listen(server);
    const tasks = await Promise.all(Array.from({length: 8}, async (_, i) => {
      const created = await request('/api/tasks', 'POST', {title: `Test ${i}`});
      assert.equal(created.status, 201);
      const record = await created.json();
      assert.deepEqual(await (await request(`/api/tasks/${record.id}`)).json(), record);
      return record;
    }));
    assert.equal(new Set(tasks.map(task => task.id)).size, 8);
    const check = async done => {
      const replies = await Promise.all(tasks.map(async task => (await request(`/api/tasks/${task.id}`)).json()));
      assert.deepEqual(replies, tasks.map(task => ({...task, done})));
    };
    await check(false);
    await Promise.all(tasks.map(async task => {
      assert.equal((await request(`/api/tasks/${task.id}`, 'PATCH', {done: true})).status, 200);
    }));
    await check(true);
  } finally { await server.drain(); }
});
