import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { startEngine } from '../host/engine.mjs';
import { Worker } from '../host/worker.mjs';
import { createRedis } from '../host/redis.mjs';
import { serve } from './serve.mjs';

const redis = process.env.HUM_TEST_REDIS, database = process.env.HUM_TEST_JOBS;
const namespace = () => randomBytes(12).toString('hex');

test('Redis requires a namespace and verified TLS away from loopback, without reflecting credentials', () => {
  for (const [url, name] of [['redis://user:secret@db.test', 'reports'], ['redis://localhost?host=db.test', 'reports'],
    ['rediss://user:secret@db.test/0?tls=false', 'reports'], ['redis://127.0.0.1', undefined], ['redis://127.0.0.1', 'a:b']]) {
    assert.throws(() => createRedis(url, name), {message: 'Invalid Hum Redis configuration.'});
  }
});

test('rotation across replicas revokes the old ID, preserves quotas and never revives a logout', {skip: !redis}, async t => {
  const ns = namespace();
  const hosts = [createRedis(redis, ns), createRedis(redis, ns)];
  t.after(() => hosts.forEach(h => h.close()));
  await Promise.all(hosts.map(h => h.connect()));
  const [a, b] = hosts.map(h => h.records('access', 1, 1));
  const alice = {user: 'alice', roles: []}, bob = {user: 'bob', roles: []};
  await a.put('first', alice, 60000);
  assert.deepEqual(await b.get('first'), alice);
  await assert.rejects(b.put('second', bob, 60000), {status: 503});
  await b.put('second', bob, 60000, 'first');
  assert.equal(await a.get('first'), undefined);
  assert.equal(await a.remove('first'), false);
  assert.equal(await a.remove('second'), true);
  await assert.rejects(b.put('stale', bob, 60000, 'second'), {status: 401});
  await a.put('new', alice, 60000);
  assert.equal(await b.remove('new'), true);
  hosts[0].close();
  await assert.rejects(a.get('new'), {status: 503});
});

test('a reservation or running consumer excludes other producers until SQL finishes', {skip: !redis}, async t => {
  const ns = namespace(), a = createRedis(redis, ns), b = createRedis(redis, ns);
  t.after(() => { a.close(); b.close(); });
  await Promise.all([a.connect(), b.connect()]);
  const selection = await a.claim('producer', 3000);
  assert.equal(await b.claim('producer', 3000), undefined);
  await selection.finish('["first",1]');
  assert.equal(await a.claim('producer', 3000), undefined);
  const job = await b.claim('consumer', 3000);
  assert.equal(job.ticket, '["first",1]');
  await assert.rejects(selection.finish('["stale",1]'), {status: 503});
  assert.equal(await a.claim('both', 3000), undefined);
  await job.finish();
  assert.equal(await a.claim('consumer', 3000), undefined);
  const next = await a.claim('producer', 3000);
  await next.finish();
});

test('a tick queued before writer shutdown leaves the ticket for another consumer', {skip: !redis}, async t => {
  const queue = createRedis(redis, namespace());
  t.after(() => queue.close());
  await queue.connect();
  const selection = await queue.claim('producer', 3000);
  await selection.finish('["report",3]');
  const worker = new Worker({command: resolve('hum'), args: ['worker', 'examples/jobs']});
  t.after(async () => { worker.stop(); await worker.closed; });
  await worker.probe();
  const engine = await startEngine(worker, JSON.parse, {database: ':memory:', readers: 0, startWorker: opts => new Worker(opts)});
  const tick = engine.schedule(() => queue.claim('consumer', 3000));
  worker.stop();
  await assert.rejects(tick, {status: 503});
  const remaining = await queue.claim('consumer', 3000);
  assert.equal(remaining.ticket, '["report",3]');
  await remaining.finish();
});

test('two schedulers hand committed jobs through Redis without duplicate SQL effects', {skip: !redis || !database}, async t => {
  const {Client} = await import('pg');
  const admin = new Client({connectionString: database});
  await admin.connect();
  t.after(() => admin.end());
  const existing = await admin.query("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
  assert.equal(existing.rowCount, 0, 'HUM_TEST_JOBS needs a separate, empty disposable database');
  try {
    await t.test('reserve on one process and perform on a peer', async t => {
      const redisNamespace = namespace();
      const options = {redis, redisNamespace, database};
      const a = await serve(t, 'jobs', undefined, {...options, jobRole: 'producer'});
      const b = await serve(t, 'jobs', undefined, {...options, jobRole: 'consumer'});
      for (const id of ['one', 'two']) {
        const res = await fetch(a + '/reports', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id, source:'sales'})});
        assert.equal(res.status, 202);
      }
      const deadline = Date.now() + 9000;
      do {
        const result = await fetch(b + '/reports');
        assert.equal(result.status, 200);
        if ((await result.json()).length === 2) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      const {rows} = await admin.query('SELECT id,state,attempt FROM hum_jobs ORDER BY id');
      assert.deepEqual(rows, ['one','two'].map(id => ({id, state:'done', attempt:1})));
      assert.equal((await admin.query("SELECT completed FROM report_sources WHERE name='sales'")).rows[0].completed, 2);
      assert.equal((await fetch(a + '/readyz')).status, 200);
    });
  } finally { await admin.query('DROP TABLE IF EXISTS reports, report_sources, hum_schedules, hum_jobs, hum_migrations'); }
});
