import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Worker } from '../host/worker.mjs';
import { openSql } from '../host/sql.mjs';
import { serve } from './serve.mjs';

// Use the actual compiled example and SQLite adapter with a controlled tick clock.
// Restarting drops all worker memory and reopens the same file.
async function application(t, database = ':memory:') {
  const worker = new Worker({command:resolve('hum'), args:['worker', 'examples/jobs']});
  let db;
  t.after(async () => { worker.stop(); await worker.closed; db?.close(); });
  assert.equal(await worker.probe(), 'http');
  db = openSql(database, worker.migrations);
  async function send(line, read = false) {
    db.begin(read);
    let commit = false;
    try {
      const reply = await worker.exchange(line + '\n', bytes => JSON.parse(bytes.toString()), async payload => db.request(payload));
      commit = reply.status < 400;
      return {status:reply.status, body:reply.body ? JSON.parse(reply.body) : undefined};
    } finally { assert.equal(db.finish(commit), commit); }
  }
  return {
    get: path => send(`GET\t${path}\t\t\t`, true),
    post: (path, body) => send(`POST\t${path}\t\tapplication/json\t${JSON.stringify(body)}`),
    remove: path => send(`DELETE\t${path}\t\t\t`),
    tick: now => send(`TICK\t${now}`),
    reserve: now => send(`RESERVE\t${now}`),
    perform: (id, attempt) => send(`PERFORM\t${id}\t${attempt}`),
  };
}

test('enqueue shares the request commit, duplicate IDs keep their original work, and only due work runs', async t => {
  const app = await application(t);
  assert.equal((await app.post('/reports', {id:'orphan', source:'missing'})).status, 422);
  assert.equal((await app.get('/jobs/orphan')).status, 404);
  assert.equal((await app.post('/reports', {id:'late', source:'sales', at:100})).status, 202);
  assert.equal((await app.post('/reports', {id:'late', source:'forecast'})).status, 409);
  assert.equal((await app.tick('100\t/forged\t\t\t')).status, 400);
  await app.tick(99);
  assert.equal((await app.get('/jobs/late')).body.attempt, 0);
  await app.tick(100);
  await app.tick(101);
  assert.deepEqual((await app.get('/reports')).body, [{id:'late', source:'sales'}]);
  assert.equal((await app.get('/jobs/late')).body.state, 'done');
});

test('a lost claim consumes an attempt, and a retried job commits its SQL effect once after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-jobs-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const database = join(dir, 'reports.sqlite');
  await t.test('stop between claim and work', async t => {
    const app = await application(t, database);
    assert.equal((await app.post('/reports', {id:'restart', source:'forecast'})).status, 202);
    await app.tick(100);
    assert.equal((await app.get('/jobs/restart')).body.state, 'running');
  });
  await t.test('recover, roll back an unavailable source, and publish it before the last attempt', async t => {
    const app = await application(t, database);
    await app.tick(101);
    assert.equal((await app.get('/jobs/restart')).body.attempt, 1);
    await app.tick(200);
    assert.equal((await app.tick(201)).status, 409);
    assert.deepEqual((await app.get('/reports')).body, []);
    assert.equal((await app.post('/sources/forecast/publish', {})).status, 204);
    await app.tick(300);
    await app.tick(301);
    const row = (await app.get('/jobs/restart')).body;
    assert.equal(row.attempt, 3);
    assert.equal(row.state, 'done');
  });
  await t.test('completed work does not run again', async t => {
    const app = await application(t, database);
    await app.tick(1000);
    assert.deepEqual((await app.get('/reports')).body, [{id:'restart', source:'forecast'}]);
    assert.equal((await app.get('/jobs/restart')).body.state, 'done');
  });
});

test('a distributed ticket cannot execute the wrong attempt or replay a completed report', async t => {
  const app = await application(t);
  assert.equal((await app.post('/reports', {id:'ticket', source:'sales'})).status, 202);
  assert.deepEqual((await app.reserve(15)).body, ['ticket', 1]);
  assert.equal((await app.perform('ticket', '1\textra')).status, 400);
  assert.deepEqual((await app.reserve(17)).body, ['ticket', 2]);
  assert.equal((await app.perform('ticket', 1)).status, 204);
  assert.deepEqual((await app.get('/reports')).body, []);
  for (let i = 0; i < 2; i++) assert.equal((await app.perform('ticket', 2)).status, 204);
  assert.deepEqual((await app.get('/reports')).body, [{id:'ticket', source:'sales'}]);
  assert.equal((await app.get('/jobs/ticket')).body.state, 'done');
});

test('one tick cannot drain a burst or start jobs ahead of an earlier eligible job', async t => {
  const app = await application(t);
  for (const [id, at] of [['later', 5], ['first', 2], ['middle', 3]]) {
    assert.equal((await app.post('/reports', {id, at, source:'sales'})).status, 202);
  }
  await app.tick(10);
  const jobs = [];
  for (const id of ['first', 'middle', 'later']) jobs.push((await app.get(`/jobs/${id}`)).body);
  assert.deepEqual(jobs.map(job => [job.state, job.attempt]), [['running', 1], ['queued', 0], ['queued', 0]]);
  await app.tick(11);
  assert.deepEqual((await app.get('/reports')).body, [{id:'first', source:'sales'}]);
});

test('expired attempts terminate without running or partially writing a fourth time', async t => {
  const app = await application(t);
  await app.post('/reports', {id:'exhausted', source:'forecast'});
  for (const time of [10, 100, 1000]) {
    await app.tick(time);
    assert.equal((await app.tick(time + 1)).status, 409);
  }
  await app.tick(2000);
  await app.post('/sources/forecast/publish', {});
  await app.tick(3000);
  await app.tick(3001);
  const row = (await app.get('/jobs/exhausted')).body;
  assert.equal(row.attempt, 3);
  assert.equal(row.state, 'failed');
  assert.deepEqual((await app.get('/reports')).body, []);
});

test('overdue schedules retain their anchor across restart and cancellation keeps existing occurrences', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-schedules-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const database = join(dir, 'schedules.sqlite');
  await t.test('materialize only the latest slot', async t => {
    const app = await application(t, database);
    assert.equal((await app.post('/schedules', {id:'weekly', source:'sales', at:10, every:7})).status, 201);
    await app.tick(32); // Slots 10, 17 and 24 were missed, 31 is the latest due.
    await app.tick(33);
    assert.deepEqual((await app.get('/reports')).body, [{id:'weekly:31', source:'sales'}]);
  });
  await t.test('reopen, reject a replacement, then cancel after the next slot was queued', async t => {
    const app = await application(t, database);
    assert.equal((await app.post('/schedules', {id:'weekly', source:'forecast', at:0, every:1})).status, 409);
    await app.tick(37);
    await app.tick(38);
    assert.equal((await app.remove('/schedules/weekly')).status, 204);
    await app.tick(39);
    await app.tick(1000);
    await app.tick(1001);
    assert.deepEqual((await app.get('/reports')).body, [{id:'weekly:31', source:'sales'}, {id:'weekly:38', source:'sales'}]);
  });
});

test('serving the example drives report generation without an HTTP tick endpoint', async t => {
  const base = await serve(t, 'jobs');
  assert.equal((await fetch(base + '/tick', {method:'POST'})).status, 404);
  const created = await fetch(base + '/reports', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:'today', source:'sales'})});
  assert.equal(created.status, 202);
  const deadline = Date.now() + 8000;
  do {
    const reports = await (await fetch(base + '/reports')).json();
    if (reports.some(row => row.id === 'today' && row.source === 'sales')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The host timer did not dispatch the queued report');
});

test('native SQLite runs due reports without HTTP ticks and rolls failed work back', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-native-jobs-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  Object.assign(env, {HUM_NATIVE_SQLITE:dir, HUM_NATIVE_WORKERS:'2'});
  let child, done;
  t.after(async () => { child?.kill(); await done; rmSync(dir, {recursive:true, force:true}); });
  // A cold companion build can take minutes. Inspect the queue before reserving
  // a port or timing HTTP readiness; startup must still create the database.
  const plan = await promisify(execFile)('./hum', ['migrate', '--native', 'examples/jobs', '--status'], {env});
  assert.match(plan.stdout, /pending\thum-schedules-v1/);
  assert.deepEqual(readdirSync(dir), []);
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const {port} = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  child = spawn('./hum', ['native', 'examples/jobs', String(port)], {env, stdio:['ignore','ignore','pipe']});
  let log = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-4096); });
  done = once(child, 'close');
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  for (;;) {
    try { assert.equal((await fetch(base + '/')).status, 200); break; }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) assert.fail('Native jobs listener did not start: ' + log);
      await delay(50);
    }
  }
  const post = (path, data) => fetch(base + path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)});
  assert.equal((await post('/tick', {})).status, 404);
  assert.equal((await post('/reports', {id:'orphan', source:'missing'})).status, 422);
  assert.equal((await fetch(base + '/jobs/orphan')).status, 404);
  assert.equal((await post('/reports', {id:'unpublished', source:'forecast'})).status, 202);
  assert.equal((await post('/reports', {id:'today', source:'sales'})).status, 202);
  assert.equal((await post('/reports', {id:'today', source:'forecast'})).status, 409);
  assert.equal((await post('/reports', {id:'future', source:'sales', at:4294967295})).status, 202);
  assert.equal((await post('/schedules', {id:'scheduled', source:'sales', at:1, every:4294967295})).status, 201);

  const status = async id => (await fetch(base + '/jobs/' + id)).json();
  const until = Date.now() + 25000; // Three leases expire after 2 + 4 + 8 seconds.
  let failed;
  do {
    failed = await status('unpublished');
    if (failed.state === 'failed') break;
    await delay(250);
  } while (Date.now() < until);
  assert.equal(failed.state, 'failed', 'Unpublished report never exhausted its attempts: ' + log);
  assert.equal(failed.attempt, 3);
  assert.equal((await status('future')).attempt, 0);
  assert.equal((await status('today')).state, 'done');
  assert.deepEqual(await (await fetch(base + '/reports')).json(), [{id:'scheduled:1', source:'sales'}, {id:'today', source:'sales'}]);

  // The companion owns an exclusive connection. Inspect its committed counters
  // only after shutdown, including the absence of effects from failed attempts.
  child.kill();
  await done;
  const db = new DatabaseSync(join(dir, 'app.sqlite'), {readOnly:true});
  try {
    assert.deepEqual(db.prepare('SELECT name,requests,completed FROM report_sources ORDER BY name').all().map(row => ({...row})), [
      {name:'forecast', requests:1, completed:0}, {name:'sales', requests:3, completed:2},
    ]);
  } finally { db.close(); }
});
