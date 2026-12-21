import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer as tcpServer, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as tlsConnect } from 'node:tls';
import { test } from 'node:test';
import { startEngine } from '../host/engine.mjs';
import { Worker } from '../host/worker.mjs';
import { createRedis } from '../host/redis.mjs';
import { createServer } from '../host/server.mjs';
import { serve } from './serve.mjs';

const redis = process.env.HUM_TEST_REDIS, database = process.env.HUM_TEST_JOBS;
const namespace = () => randomBytes(12).toString('hex');

// Only interrupt sockets owned by this test; no server-wide pause, shutdown or CLIENT KILL.
async function redisRelay(t) {
  const url = new URL(redis), host = url.hostname.replace(/^\[(.*)\]$/, '$1'), port = Number(url.port || 6379);
  const secure = url.protocol === 'rediss:', peers = new Map();
  if (!secure && !(url.protocol === 'redis:' && (host === 'localhost' || host === '::1' || isIP(host) === 4 && host.startsWith('127.'))))
    throw new Error('Redis test relay requires loopback or verified TLS.');
  let blocked = false, holdHandshake = false, stalledBytes = 0;
  const server = tcpServer(front => {
    if (blocked && !holdHandshake) return front.destroy();
    const back = secure ? tlsConnect({host, port, servername:isIP(host) ? undefined : host}) : connect({host, port});
    peers.set(front, back);
    const drop = () => { peers.delete(front); front.destroy(); back.destroy(); };
    front.on('error', drop).on('close', drop); back.on('error', drop).on('close', drop);
    front.on('data', bytes => { if (blocked) stalledBytes += bytes.length; });
    front.pipe(back);
    if (!holdHandshake) back.pipe(front);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { for (const socket of peers.keys()) socket.destroy(); server.close(done); }));
  url.protocol = 'redis:'; url.hostname = '127.0.0.1'; url.port = server.address().port;
  return {url:url.href, get stalledBytes() { return stalledBytes; },
    stall() { blocked = true; for (const [front, back] of peers) back.unpipe(front).pause(); },
    cut() { blocked = true; for (const socket of peers.keys()) socket.destroy(); },
    restore() { blocked = false; for (const [front, back] of peers) back.pipe(front); },
    stallReconnect() {
      holdHandshake = true; this.cut();
      return once(server, 'connection', {signal:AbortSignal.timeout(5000)});
    }};
}

async function until(check) {
  const end = Date.now() + 8000;
  do { if (await check()) return; await delay(25); } while (Date.now() < end);
  assert.fail('Timed out waiting for the Redis dependency transition');
}

async function sessionRequest(base, method, path, headers) {
  const port = new URL(base).port, host = `hum-${port}.localhost:${port}`;
  const req = request(base + path, {method, headers:{Host:host, Origin:`http://${host}`, ...headers}});
  const response = once(req, 'response'); req.end();
  const [res] = await response;
  res.resume(); await once(res, 'end');
  return {status:res.statusCode, cookie:res.headers['set-cookie']?.[0].split(';')[0]};
}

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

test('stalled session Redis withdraws readiness; recovery respects revocation and keeps application state', {skip: !redis}, async t => {
  const relay = await redisRelay(t), dir = mkdtempSync(join(tmpdir(), 'hum-redis-ready-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const key = randomBytes(32).toString('base64url'), keys = join(dir, 'access');
  writeFileSync(keys, `operator ${createHash('sha256').update(key).digest('hex')}\n`, {mode:0o600});
  const options = {keys, redisNamespace:namespace(), metrics:true};
  const base = await serve(t, 'server', undefined, {...options, database:join(dir, 'app.sqlite'), redis:relay.url});
  const peer = await serve(t, 'server', undefined, {...options, redis});
  const headers = {Authorization:`Bearer ${key}`}, endpoint = '/_hum/metrics';
  const status = async (path, init) => (await fetch(base + path, init)).status;
  const metrics = async () => (await fetch(base + endpoint, {headers})).text();
  const signIn = () => sessionRequest(base, 'POST', '/_hum/session', headers);
  const revoked = await signIn(), retained = await signIn();
  assert.equal(revoked.status, 204); assert.equal(retained.status, 204);
  const post = {method:'POST', headers:{...headers, 'Content-Type':'application/json'}, body:'{"title":"Before Redis stalled"}'};
  assert.equal(await status('/api/tasks', post), 201);
  relay.stall();
  const checks = Array.from({length:8}, () => status('/readyz', {signal:AbortSignal.timeout(6000)}));
  await until(() => relay.stalledBytes > 0);
  assert.equal(await status('/healthz'), 200);
  assert.equal((await sessionRequest(peer, 'DELETE', '/_hum/session', {Cookie:revoked.cookie})).status, 204);
  assert.deepEqual(await Promise.all(checks), Array(8).fill(503));
  assert.equal(relay.stalledBytes, Buffer.byteLength('*1\r\n$4\r\nping\r\n'), 'overlapping probes send only one PING');
  await until(async () => /^hum_recovery_failures_total [1-9]/m.test(await metrics()));
  const down = await metrics();
  assert.match(down, /^hum_dependency_up\{dependency="redis"\} 0$/m);
  assert.match(down, /^hum_dependency_recovery_attempts_total\{dependency="redis"\} [1-9]/m);
  assert.match(down, /^hum_dependency_recovery_failures_total\{dependency="redis"\} [1-9]/m);
  assert.match(down, /^hum_dependency_recovery_attempts_total\{dependency="pool"\} 0$/m);
  const timestamp = snapshot => Number(snapshot.match(/^hum_last_healthy_timestamp_seconds (\S+)$/m)[1]);
  assert.ok(timestamp(down) > 0);
  assert.equal(await status(endpoint), 401);
  assert.equal((await sessionRequest(base, 'GET', endpoint, {Cookie:retained.cookie})).status, 503);
  assert.equal(await status('/api/tasks', post), 503);
  relay.restore();
  await until(async () => await status('/readyz') === 200);
  const up = await metrics();
  assert.match(up, /^hum_dependency_up\{dependency="redis"\} 1$/m);
  assert.match(up, /^hum_recoveries_total 1$/m);
  assert.match(up, /^hum_dependency_recoveries_total\{dependency="redis"\} 1$/m);
  assert.match(up, /^hum_dependency_recoveries_total\{dependency="pool"\} 0$/m);
  assert.ok(timestamp(up) > timestamp(down));
  assert.ok(!up.includes(key) && !up.includes(options.redisNamespace) && !up.includes(revoked.cookie));
  assert.equal((await sessionRequest(base, 'GET', endpoint, {Cookie:revoked.cookie})).status, 401);
  assert.equal((await sessionRequest(base, 'GET', endpoint, {Cookie:retained.cookie})).status, 200);
  assert.equal((await (await fetch(base + '/api/tasks/3', {headers})).json()).title, 'Before Redis stalled');
  assert.equal(await status('/api/tasks/4', {headers}), 404);
});

test('a Redis disconnect does not reset an in-memory application', {skip: !redis}, async t => {
  const relay = await redisRelay(t), dir = mkdtempSync(join(tmpdir(), 'hum-redis-memory-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const key = randomBytes(32).toString('base64url'), keys = join(dir, 'keys');
  writeFileSync(keys, `reader ${createHash('sha256').update(key).digest('hex')}\n`);
  const host = createServer({command:resolve('hum'), args:['worker', 'examples/server'], keys,
    database:':memory:', redis:relay.url, redisNamespace:namespace()});
  t.after(() => host.drain());
  await host.probe();
  host.listen(0, '127.0.0.1'); await once(host, 'listening');
  const base = `http://127.0.0.1:${host.address().port}`;
  const headers = {Authorization:`Bearer ${key}`, 'Content-Type':'application/json'};
  assert.equal((await fetch(base + '/api/tasks', {method:'POST', headers, body:'{"title":"Keep me"}'})).status, 201);
  relay.cut();
  await until(async () => (await fetch(base + '/readyz')).status === 503);
  relay.restore();
  await until(async () => (await fetch(base + '/readyz')).status === 200);
  assert.equal((await (await fetch(base + '/api/tasks/3', {headers})).json()).title, 'Keep me');
  const [handshake] = await relay.stallReconnect();
  const closed = once(handshake, 'close', {signal:AbortSignal.timeout(5000)});
  await Promise.all([host.drain(), closed]);
  assert.equal(host.listening, false);
});

async function rollingHost(t, relay) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-redis-drain-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const key = randomBytes(32).toString('base64url'), keys = join(dir, 'keys');
  writeFileSync(keys, `reader ${createHash('sha256').update(key).digest('hex')}\n`);
  const router = `console.log('http\\t1'); require('node:readline').createInterface({input:process.stdin}).on('line', () =>
    console.log(JSON.stringify({status:200,kind:'text',body:'served',title:'',allow:'',location:''})));`;
  const host = createServer({command:process.execPath, args:['-e', router], keys, metrics:true,
    redis:relay.url, redisNamespace:namespace(), preDrainMs:1500});
  t.after(() => host.drain());
  await host.probe();
  host.listen(0, '127.0.0.1'); await once(host, 'listening');
  const base = `http://127.0.0.1:${host.address().port}`;
  const get = path => fetch(base + path, {headers:{Authorization:`Bearer ${key}`}});
  return {host, get, metrics:async () => (await get('/_hum/metrics')).text()};
}

test('drain withdraws a pending Redis probe before the stalled PING is released', {skip: !redis}, async t => {
  const relay = await redisRelay(t), {host, get} = await rollingHost(t, relay);
  relay.stall();
  const pending = get('/readyz');
  await until(() => relay.stalledBytes > 0);
  const stopping = host.drain();
  assert.equal((await get('/readyz')).status, 503);
  assert.equal((await pending).status, 503); // Neither response waits behind the PING.
  relay.restore();
  assert.equal(await (await get('/')).text(), 'served');
  await stopping;
});

for (const success of [true, false]) {
  test(`a Redis reconnect that ${success ? 'succeeds' : 'fails'} during grace counts its outcome without readmitting the host`, {skip: !redis}, async t => {
    const relay = await redisRelay(t), {host, get, metrics} = await rollingHost(t, relay);
    const [handshake] = await relay.stallReconnect();
    const stopping = host.drain();
    const before = await metrics();
    assert.match(before, /^hum_dependency_recovery_attempts_total\{dependency="redis"\} 1$/m);
    const healthy = sample => sample.match(/^hum_last_healthy_timestamp_seconds (\S+)$/m)[1];
    if (success) relay.restore(); else handshake.destroy();
    const outcome = success ? 'recoveries' : 'recovery_failures';
    let after;
    await until(async () => (after = await metrics()).includes(`hum_dependency_${outcome}_total{dependency="redis"} 1\n`));
    assert.ok(after.includes(`hum_${outcome}_total 1\n`));
    assert.equal(healthy(after), healthy(before));
    assert.equal((await get('/readyz')).status, 503);
    assert.equal((await get('/')).status, success ? 200 : 503);
    await stopping;
  });
}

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
      const {Redis} = await import('ioredis');
      const owner = new Redis(redis, {retryStrategy:null});
      t.after(() => owner.disconnect());
      // Don't cut an empty producer tick between acquisition and release: a real
      // abandoned lease outlives the test's deadline for the first report.
      const lease = `hum:${redisNamespace}:jobs:lease`;
      assert.equal(await owner.set(lease, 'startup', 'EX', 90, 'NX'), 'OK');
      const relay = await redisRelay(t);
      const a = await serve(t, 'jobs', undefined, {...options, redis:relay.url, jobRole:'producer', metrics:true});
      const consumer = await redisRelay(t);
      const b = await serve(t, 'jobs', undefined, {...options, redis:consumer.url, jobRole:'consumer', metrics:true});
      relay.cut();
      await until(async () => (await fetch(a + '/readyz')).status === 503);
      assert.match(await (await fetch(a + '/_hum/metrics')).text(), /^hum_dependency_up\{dependency="redis"\} 0$/m);
      relay.restore();
      await until(async () => (await fetch(a + '/readyz')).status === 200);
      assert.equal(await owner.del(lease), 1);
      async function submit(id) {
        const res = await fetch(a + '/reports', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id, source:'sales'})});
        assert.equal(res.status, 202);
      }
      // Lose just this consumer's transient lease while PERFORM is in SQL.
      // Redis is already healthy again when the worker finishes that attempt.
      await admin.query('BEGIN');
      try {
        await admin.query('LOCK TABLE reports IN SHARE MODE');
        await submit('one');
        await until(async () => (await admin.query("SELECT 1 FROM pg_locks WHERE relation='reports'::regclass AND mode='RowExclusiveLock' AND NOT granted")).rowCount === 1);
        consumer.cut();
        await until(async () => (await fetch(b + '/readyz')).status === 503);
        assert.equal(await owner.del(lease), 1);
        consumer.restore();
        await until(async () => (await fetch(b + '/readyz')).status === 200);
      } finally { await admin.query('ROLLBACK'); }
      // Submission and completion both update the sales row. Observe the first
      // commit before the next SERIALIZABLE write; never retry a failed POST.
      await until(async () => (await admin.query("SELECT state FROM hum_jobs WHERE id='one'")).rows[0]?.state === 'done');
      await submit('two');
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
      assert.match(await (await fetch(b + '/_hum/metrics')).text(), /^hum_recoveries_total 1$/m);
      assert.equal((await fetch(a + '/readyz')).status, 200);
    });
  } finally { await admin.query('DROP TABLE IF EXISTS reports, report_sources, hum_schedules, hum_jobs, hum_migrations'); }
});
