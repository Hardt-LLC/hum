import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openStore } from '../host/store.mjs';
import { openDatabase } from '../host/database.mjs';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../host/server.mjs';

const origin = 'https://desk.example.test';
const secret = randomBytes(32).toString('hex');
const click = JSON.stringify({revision: '0', slot: 0, kind: 'click', fields: []});

async function service(t, options = {}) {
  const logs = [];
  const server = createServer({
    command: resolve('hum'), args: ['worker', 'examples/counter'], proxy: {origin, secret},
    workerEnv: process.env, // Local Docker CLI needs its user context; release workers run directly.
    log: entry => logs.push(entry), ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await server.drain();
  });
  function start(path, user, token, headers = {}) {
    const req = request({
      hostname: '127.0.0.1', port: server.address().port, path, method: token ? 'POST' : 'GET',
      headers: {
        Host: 'desk.example.test',
        ...(user && {'X-Hum-Proxy': secret, 'X-Hum-User': user}),
        ...(token && {'X-Hum-Session': token, Origin: origin, 'Content-Type': 'application/json'}),
        ...headers,
      },
    });
    const result = once(req, 'response').then(async ([res]) => {
      let text = '';
      res.setEncoding('utf8');
      for await (const chunk of res) text += chunk;
      return {status: res.statusCode, text, retry: res.headers['retry-after'], connection: res.headers.connection};
    });
    return {req, result};
  }
  function send(path, user, token, headers, body) {
    const {req, result} = start(path, user, token, headers);
    req.end(body);
    return result;
  }
  async function open(user) {
    const {status, text} = await send('/', user);
    assert.equal(status, 200);
    return text.match(/data-hum-session="([^"]+)"/)[1];
  }
  return {server, logs, send, open, start};
}

test('a proxy credential alone cannot operate another user’s session or disclose it in logs', async t => {
  const {open, send, logs} = await service(t);
  assert.equal((await send('/')).status, 403);
  assert.equal((await send('/hum.js', 'lee', null, {'X-Hum-Proxy': 'invalid'})).status, 403);
  const token = await open('private-owner');
  for (const path of ['/_hum', '/_hum/close']) {
    assert.equal((await send(path, 'kim', token)).status, 410);
    assert.equal((await send(path, 'private-owner', token, {Origin: 'https://elsewhere.test'})).status, 403);
  }
  const data = JSON.stringify({ ...JSON.parse(click), fields: [['text', 'not-for-logs']] });
  const response = await send('/_hum?do-not-log', 'private-owner', token, {}, data);
  assert.equal(JSON.parse(response.text).revision, '1');
  assert.ok(logs.some(entry => entry.status === 200 && entry.method === 'POST'));
  const log = JSON.stringify(logs);
  for (const value of [secret, token, 'private-owner', 'not-for-logs', 'do-not-log']) assert.ok(!log.includes(value));
});

test('quota rejects new documents without evicting live ones; close frees the slot', async t => {
  const {send, open} = await service(t, {maxSessions: 2, maxPerUser: 1});
  for (const path of ['/healthz', '/readyz']) assert.equal((await send(path)).status, 200);
  const a = await open('lee');
  assert.equal((await send('/', 'lee')).status, 429);
  const b = await open('kim');
  assert.equal((await send('/', 'park')).status, 503);
  assert.equal((await send('/_hum', 'lee', a, {}, click)).status, 200);
  assert.equal((await send('/_hum/close', 'lee', a)).status, 204);
  assert.equal((await send('/_hum', 'lee', a, {}, click)).status, 410);
  assert.notEqual(await open('lee'), a);
  assert.equal((await send('/_hum', 'kim', b, {}, click)).status, 200);
});

test('event throttling does not block cleanup or a different user', async t => {
  const {send, open} = await service(t, {proxy: {origin, secret, requestsPerMinute: 1}});
  const token = await open('kim');
  const blocked = await send('/_hum', 'kim', token, {}, click);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.retry) > 0);
  assert.equal((await send('/_hum/close', 'kim', token)).status, 204);
  await open('lee');
});

test('draining allows a request whose body is in progress to finish', async t => {
  const {server, start, open} = await service(t);
  const token = await open('lee');
  const arrived = once(server, 'request');
  const {req, result} = start('/_hum', 'lee', token);
  req.write(click.slice(0, 5));
  await arrived;
  const closed = server.drain();
  req.end(click.slice(5));
  const response = await result;
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).revision, '1');
  await closed;
  assert.equal(server.listening, false);
});

test('an unfinished body cannot hold shutdown open indefinitely', {timeout: 4000}, async t => {
  const {server, start, open} = await service(t, {shutdownTimeoutMs: 50});
  const token = await open('lee');
  const arrived = once(server, 'request');
  const {req, result} = start('/_hum', 'lee', token);
  req.write('{');
  await arrived;
  await Promise.all([assert.rejects(result, {code: 'ECONNRESET'}), server.drain()]);
  assert.equal(server.listening, false);
});

test('a worker unable to produce a first screen fails the startup probe', async t => {
  const {server, send} = await service(t, {command: '/bin/cat', args: [], frameTimeoutMs: 60});
  await assert.rejects(server.probe(), {status: 504});
  assert.equal((await send('/readyz')).status, 503);
});

test('a malformed HTTP reply retires the shared worker without exposing or resetting it', async t => {
  const {server, send, logs} = await service(t, {metrics: true, command: process.execPath, args: ['-e', `
    process.stdout.write('http\\t1\\n');
    process.stdin.once('data', () => console.log(JSON.stringify({status: 303, kind: 'redirect',
      body: '', title: '', allow: '', location: '//private-worker-output'})));
  `]});
  assert.equal(await server.probe(), 'http');
  const failure = await send('/private-target', 'private-user');
  assert.equal(failure.status, 502);
  assert.equal((await send('/readyz')).status, 503);
  assert.equal((await send('/healthz')).status, 200);
  assert.equal((await send('/private-target', 'private-user')).status, 503);
  assert.equal((await send('/_hum/metrics')).status, 403);
  const scrape = await send('/_hum/metrics', 'private-user');
  assert.equal(scrape.status, 200);
  assert.match(scrape.text, /hum_http_requests_total\{method="GET",status="502"\} 1/);
  for (const value of ['private-worker-output', 'private-target', 'private-user'])
    assert.ok(!(failure.text + JSON.stringify(logs)).includes(value));
});

// Hold the greeting until the test has changed the file. A stat before spawning
// a replacement is not enough: SQLite must open the original file without CREATE.
for (const [target, rotate] of [['snapshot', false], ['SQL', false], ['SQL', true], ['accounts', false], ['accounts', true], ['PostgreSQL accounts', false]]) {
  const postgres = target === 'PostgreSQL accounts';
  test(`recovery refuses a ${rotate ? 'replaced' : 'missing'} ${target} file during the worker handshake`,
    {timeout:8000, skip:process.platform === 'win32' ? 'Windows SQLite pins can deny renames' :
      postgres && !process.env.HUM_TEST_RECOVERY_POSTGRES && 'requires a separate disposable PostgreSQL database'}, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hum-reopen-'));
    const gate = tcpServer();
    gate.listen(0, '127.0.0.1');
    await once(gate, 'listening');
    t.after(() => { gate.close(); rmSync(dir, {recursive:true, force:true}); });
    const app = join(dir, 'app #%.db'), account = join(dir, 'accounts #%.db');
    // These absent intermediate directories are removed by the driver's path normalization.
    const database = postgres ? process.env.HUM_TEST_RECOVERY_POSTGRES : `${dir}/unused/../app #%.db`;
    if (postgres) assert.ok(/^postgres(?:ql)?:\/\//i.test(database), 'Expected a disposable PostgreSQL URL');
    const accounts = target.endsWith('accounts') ? `${dir}/unused/../accounts #%.db` : undefined;
    const path = accounts ? account : app;
    const greeting = target === 'snapshot' ? 'http\t2' : 'http\t3\t[]';
    const {server, send} = await service(t, {database, accounts, command:process.execPath, args:['-e', `
      const gate = require('node:net').connect(${gate.address().port}, '127.0.0.1');
      gate.on('data', () => console.log(${JSON.stringify(greeting)})).on('end', () => process.exit());
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        if (line.startsWith('LOAD\\t')) console.log(line.slice(5) || '7');
      }).on('close', () => gate.end());
    `]});
    const first = once(gate, 'connection');
    const startup = server.probe();
    const [original] = await first;
    original.write('greet');
    assert.equal(await startup, 'http');
    assert.equal((await send('/readyz')).status, 200);
    const next = once(gate, 'connection');
    original.end();
    const [candidate] = await next;
    renameSync(path, path + '.saved');
    // Even a byte-identical database is not the original identity.
    if (rotate) copyFileSync(path + '.saved', path);
    candidate.write('greet');
    while (!candidate.destroyed) {
      assert.equal((await send('/readyz')).status, 503);
      await delay(10);
    }
    if (rotate) rmSync(path);
    else assert.equal(existsSync(path), false, 'recovery created a database at the missing path');
    const restored = once(gate, 'connection');
    renameSync(path + '.saved', path);
    const [replacement] = await restored;
    replacement.write('greet');
    while ((await send('/readyz')).status === 503) await delay(10);
    assert.equal((await send('/readyz')).status, 200);
    await server.drain();
  });
}

for (const pg of [false, true]) {
  test(`reviewed ${pg ? 'PostgreSQL' : 'SQLite'} recovery refuses a partial expansion then serves the complete one`,
    {timeout:12000, skip:pg && !process.env.HUM_TEST_RECOVERY_POSTGRES && 'requires a separate disposable PostgreSQL database'}, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hum-rollout-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const database = pg ? process.env.HUM_TEST_RECOVERY_POSTGRES : join(dir, 'app.sqlite');
    if (pg) assert.match(database, /^postgres(?:ql)?:\/\//i);
    const reviewed = [{id:'compat-notes', sql:'CREATE TABLE compat_notes(body TEXT)'},
      {id:'compat-body', sql:'CREATE INDEX compat_body ON compat_notes(body)'}];
    const path = join(dir, 'next.json');
    writeFileSync(path, JSON.stringify(reviewed));
    await (await openDatabase(database, [])).close(); // Dedicated fixture; never replace a nonempty history.
    const gate = tcpServer();
    gate.listen(0, '127.0.0.1');
    await once(gate, 'listening');
    t.after(() => gate.close());
    const {server, send} = await service(t, {database, migrationsCompat:path, command:process.execPath, args:['-e', `
      const gate = require('node:net').connect(${gate.address().port}, '127.0.0.1');
      gate.on('data', () => console.log('http\\t3\\t[]')).on('end', () => process.exit());
      process.stdin.on('end', () => gate.end()).resume();
    `]});
    const first = once(gate, 'connection');
    const startup = server.probe();
    const [original] = await first;
    original.write('greet');
    assert.equal(await startup, 'http');
    assert.equal((await send('/readyz')).status, 200);
    // Changing the mounted file must not increase or revoke permissions mid-process.
    writeFileSync(path, '[]');
    const partial = once(gate, 'connection');
    original.end();
    const [candidate] = await partial;
    await (await openDatabase(database, reviewed.slice(0, 1))).close();
    if (pg) t.after(async () => {
      const {Client} = await import('pg');
      const admin = new Client({connectionString:database});
      await admin.connect();
      try {
        await admin.query('BEGIN');
        await admin.query('DROP TABLE public.compat_notes');
        for (const {id, sql} of reviewed) await admin.query('DELETE FROM public.hum_migrations WHERE id=$1 AND sql=$2', [id,sql]);
        await admin.query('COMMIT');
      } finally { await admin.end(); }
    });
    const retry = once(gate, 'connection');
    candidate.write('greet');
    const [replacement] = await retry; // A partial manifest never installed a healthy pool.
    assert.equal((await send('/readyz')).status, 503);
    await (await openDatabase(database, reviewed)).close();
    replacement.write('greet');
    while ((await send('/readyz')).status === 503) await delay(10);
    assert.equal((await send('/readyz')).status, 200);
    await server.drain();
    if (pg) {
      writeFileSync(path, JSON.stringify(reviewed));
      const pool = await service(t, {database, migrationsCompat:path, writers:2, readers:1, command:process.execPath,
        args:['-e', `console.log('http\\t3\\t[]'); process.stdin.resume()`]});
      assert.equal(await pool.server.probe(), 'http');
      assert.equal((await pool.send('/readyz')).status, 200);
      await pool.server.drain();
    }
  });
}

test('a stalled PostgreSQL handshake cannot leave startup or drain pending', {timeout: 4500}, async t => {
  const listener = tcpServer(socket => socket.resume());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const database = `postgres://app@127.0.0.1:${listener.address().port}/test`;
  const {server, send} = await service(t, {database, frameTimeoutMs: 700, command: process.execPath,
    args: ['-e', `console.log('http\\t3\\t[]'); process.stdin.resume()`]});
  const connection = once(listener, 'connection');
  const refused = assert.rejects(server.probe(), {status: 504});
  const [socket] = await connection;
  const closed = once(socket, 'close');
  await refused;
  assert.equal((await send('/readyz')).status, 503);
  await server.drain();
  await closed;
});

test('only a PostgreSQL router can open a second writer', async t => {
  for (const writers of [0, 1.5, 9]) assert.throws(() => createServer({command: 'hum', writers}), RangeError);
  for (const greeting of ['http\t1', 'http\t2', 'http\t3\t[]']) {
    const {server} = await service(t, {database: ':memory:', writers: 2, command: process.execPath,
      args: ['-e', `console.log(${JSON.stringify(greeting)}); process.stdin.resume()`]});
    await assert.rejects(server.probe(), /PostgreSQL/);
  }
});

test('oversized raw SQL declarations and incompatible trace readers fail before readiness', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-probe-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const readers of [0, 1]) {
    const {server, send} = await service(t, {database: ':memory:', readers, command: process.execPath, args: ['-e', `
      if (${readers}) {
        const fs = require('node:fs'), marker = ${JSON.stringify(join(dir, 'writer'))};
        const first = !fs.existsSync(marker);
        if (first) fs.writeFileSync(marker, '');
        console.log(first ? 'http\\t2\\ttrace' : 'http\\t2');
        require('node:readline').createInterface({input: process.stdin}).on('line', () => console.log('0'));
      } else { console.log('http\\t3\\t' + ' '.repeat(65535) + '[]'); process.stdin.resume(); }
    `]});
    await assert.rejects(server.probe());
    assert.equal((await send('/readyz')).status, 503);
  }
});

test('a tick-only job binary remains usable locally but cannot join a distributed queue', async t => {
  const binary = {command: process.execPath, args: ['-e', `
    console.log('http\\t4\\troles\\t[]');
    process.stdin.resume();
  `]};
  const local = await service(t, {...binary, database: ':memory:'});
  assert.equal(await local.server.probe(), 'http');
  assert.equal((await local.send('/readyz')).status, 200);
  await local.server.drain();
  // A capability mismatch must fail before dialing either service.
  const shared = await service(t, {...binary, database: 'postgres://127.0.0.1:1/jobs',
    redis: 'redis://127.0.0.1:1', redisNamespace: 'legacy', jobRole: 'consumer'});
  await assert.rejects(shared.server.probe(), {status: 503, message: /rebuild.*job/i});
  assert.equal((await shared.send('/readyz')).status, 503);
});

test('a refused channel action rolls back SQL before the next request', async t => {
  const {server, send} = await service(t, {database: ':memory:', command: process.execPath, args: ['-e', `
    console.log('http\\t3\\t' + JSON.stringify([{id:'items', sql:'CREATE TABLE items(n INTEGER)'}]));
    let writing;
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (line.includes('\\t')) {
        writing = line.startsWith('POST');
        const call = writing ? ['execute', 'INSERT INTO items VALUES (1)', []] : ['query', 'SELECT count(*) AS n FROM items', []];
        console.log('SQL\\t' + JSON.stringify(call));
      } else console.log(JSON.stringify({status: writing ? 204 : 200, kind: writing ? 'publish' : 'json',
        title: writing ? 'invalid channel' : '', body: line, allow: '', location: ''}));
    });
  `]});
  await server.probe();
  assert.equal((await send('/invalid', 'lee', 'write', {}, '{}')).status, 500);
  assert.deepEqual(JSON.parse((await send('/items', 'lee')).text), [{n: 0}]);
});

test('an invalid batch rolls back only its request and a spaced batch logs every statement', async t => {
  const {server, send, logs} = await service(t, {database: ':memory:', command: process.execPath, args: ['-e', `
    console.log('http\\t3\\t' + JSON.stringify([{id:'items', sql:'CREATE TABLE items(n INTEGER)'}]));
    const add = ['INSERT INTO items VALUES (1)', []];
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (line.startsWith('POST\\t/bad')) console.log('SQL\\t' + JSON.stringify(['execute', ...add]));
      else if (line === '1') console.log('SQL\\t["batch",null]');
      else if (line.startsWith('POST')) console.log('SQL\\t[ "batch", ' + JSON.stringify([add, add]) + ']');
      else if (line.startsWith('GET')) console.log('SQL\\t["query","SELECT count(*) AS n FROM items",[]]');
      else console.log(JSON.stringify({status:200,kind:'json',title:'',body:line,allow:'',location:''}));
    });
  `]});
  await server.probe();
  assert.equal((await send('/bad', 'lee', 'write', {}, '{}')).status, 500);
  const saved = await send('/save', 'lee', 'write', {}, '{}');
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(saved.text), [1,1]);
  assert.equal(logs.find(event => event.method === 'POST' && event.status === 200).statements, 2);
  assert.deepEqual(JSON.parse((await send('/items', 'lee')).text), [{n:2}]);
});

test('a long SQL statement cannot block the worker deadline or commit earlier writes', {timeout: 6000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-deadline-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const database = join(dir, 'data.sqlite');
  const migrations = [{id:'items', sql:'CREATE TABLE items(n INTEGER)'}];
  const {server, send, logs} = await service(t, {database, frameTimeoutMs: 700, command: process.execPath, args: ['-e', `
    console.log('http\\t3\\t' + JSON.stringify(${JSON.stringify(migrations)}));
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (line.startsWith('POST')) console.log('SQL\\t["execute","INSERT INTO items VALUES (1)",[]]');
      else if (line === '1') console.log('SQL\\t' + JSON.stringify(['query',
        'SELECT count(*) AS n FROM json_each(?) a, json_each(?) b, json_each(?) c', Array(3).fill(JSON.stringify(Array(1500).fill(1)))]));
      else console.log(JSON.stringify({status:204,kind:'empty',title:'',location:'',allow:'',body:''}));
    });
  `]});
  await server.probe();
  assert.equal((await send('/slow', 'lee', 'write', {}, '{}')).status, 504);
  assert.equal((await send('/healthz')).status, 200);
  const attempt = logs.find(event => event.status === 504);
  assert.equal(attempt.statements, 2);
  assert.ok(attempt.sqlMs > attempt.workerMs / 2, 'include the stalled statement, not only the fast insert');
  assert.equal(attempt.finishMs, undefined);
  await server.drain();
  const {openSql} = await import('../host/sql.mjs');
  const db = openSql(database, migrations);
  try {
    db.begin(true);
    assert.equal(db.request('["query","SELECT count(*) AS n FROM items",[]]'), '[{"n":0}]');
    db.finish(true);
  } finally { db.close(); }
});

test('a disabled multipart upload can finish sending and receive the 415 on a reusable connection', async t => {
  const {server, start} = await service(t, {args: ['worker', 'examples/gateway']});
  await server.probe();
  const arrived = once(server, 'request');
  const {req, result} = start('/files', 'lee', 'write', {'Content-Type': 'multipart/form-data; boundary=split'});
  req.write('--split\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\n');
  // Split the envelope at the server, not just across two writes in one packet.
  await arrived;
  req.end('\x00\xff\r\n--split--\r\n', 'latin1');
  const {status, text, connection} = await result;
  assert.equal(status, 415);
  assert.match(JSON.parse(text).error, /HUM_UPLOAD_DIR/);
  assert.equal(connection, 'keep-alive');
});

test('a refused upload leaves neither a committed file ID nor a speculative writer snapshot', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-full-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const uploadDir = join(dir, 'files'), database = join(dir, 'board.sqlite');
  mkdirSync(uploadDir);
  for (let i = 0; i < 1024; i++) writeFileSync(join(uploadDir, `hum-${i.toString(16).padStart(32, '0')}.blob`), '');
  const {server, send} = await service(t, {database, uploadDir, command: process.execPath, args: ['-e', `
    let state = 'null';
    console.log('http\\t2\\ttrace');
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const [method, value, user, type, body] = line.split('\\t');
      if (method === 'LOAD') { state = value || state; console.log(state); return; }
      const write = method === 'POST';
      if (write) state = JSON.stringify(JSON.parse(body).id);
      console.log((write ? state : '') + '\\t' + JSON.stringify({status: write ? 201 : 200,
        kind: write ? 'upload' : 'json', body: write ? '' : state, title: '', allow: '', location: ''}));
    });
  `]});
  await server.probe();
  const refused = await send('/files', 'lee', 'write', {'Content-Type': 'application/octet-stream'}, 'abc');
  assert.equal(refused.status, 507);
  assert.equal((await send('/latest', 'lee')).text, 'null');
  await server.drain();
  const store = openStore(database);
  try { assert.equal(store.load(), 'null'); } finally { store.close(); }
});

test('disconnecting an active HTTP request does not deliver its reply to the next caller', {timeout: 5000}, async t => {
  const gate = tcpServer();
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  t.after(() => gate.close());
  const {server, start, send} = await service(t, {command: process.execPath, args: ['-e', `
    const input = require('node:readline').createInterface({input: process.stdin});
    process.stdout.write('http\\t1\\n');
    let count = 0;
    input.on('line', line => {
      const body = ++count + ' ' + line.split('\\t')[1];
      const reply = () => console.log(JSON.stringify({status: 200, kind: 'text', body, title: '', allow: '', location: ''}));
      if (count === 1) require('node:net').connect(${gate.address().port}, '127.0.0.1').once('data', reply);
      else reply();
    });
  `]});
  await server.probe();
  const entered = once(gate, 'connection');
  const first = start('/one', 'lee');
  const disconnected = assert.rejects(first.result, {code: 'ECONNRESET'});
  first.req.end();
  const [control] = await entered;
  t.after(() => control.destroy());
  first.req.destroy();
  await disconnected;
  const arrived = once(server, 'request');
  const next = send('/two', 'kim');
  await arrived;
  control.end('reply');
  const response = await next;
  assert.equal(response.status, 200);
  assert.equal(response.text, '2 /two');
});

test('a blocked read does not hold the next read or writer, and an uncommitted success retires the app', {timeout: 6500}, async t => {
  const gate = tcpServer();
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  t.after(() => gate.close());
  const {server, send} = await service(t, {database: ':memory:', readers: 2, command: process.execPath, args: ['-e', `
    let state = '0';
    process.stdout.write('http\\t2\\n');
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const [method, target] = line.split('\\t');
      if (method === 'LOAD') { state = target || state; console.log(state); return; }
      if (method === 'POST') state = '1';
      const prefix = target === '/save' ? state : '';
      const reply = () => console.log(prefix + '\\t' + JSON.stringify({status: 200, kind: 'text', body: state,
        title: '', allow: '', location: ''}));
      if (target === '/block') require('node:net').connect(${gate.address().port}, '127.0.0.1').once('data', reply);
      else reply();
    });
  `]});
  await server.probe();
  const entered = once(gate, 'connection');
  const blocked = send('/block', 'lee');
  const [control] = await entered;
  t.after(() => control.destroy());
  assert.equal((await send('/other', 'lee')).text, '0');
  assert.equal((await send('/save', 'lee', 'write', {}, '{}')).text, '1');
  assert.equal((await send('/next', 'lee')).text, '1');
  control.end('reply');
  assert.equal((await blocked).text, '0');
  assert.equal((await send('/broken', 'lee', 'write', {}, '{}')).status, 502);
  assert.equal((await send('/readyz')).status, 503);
  assert.equal((await send('/next', 'lee')).status, 503);
});

test('graceful shutdown commits an already dispatched write even after client disconnect', {timeout: 6000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-drain-'));
  const database = join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const gate = tcpServer();
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  t.after(() => gate.close());
  const {server, start} = await service(t, {database, command: process.execPath, args: ['-e', `
    process.stdout.write('http\\t2\\n');
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (line.startsWith('LOAD\\t')) return console.log('0');
      require('node:net').connect(${gate.address().port}, '127.0.0.1').once('data', () => {
        console.log('1\\t' + JSON.stringify({status: 204, kind: 'empty', body: '', title: '', allow: '', location: ''}));
      });
    });
  `]});
  await server.probe();
  const entered = once(gate, 'connection');
  const {req, result} = start('/save', 'lee', 'write');
  req.end('{}');
  const [control] = await entered;
  t.after(() => control.destroy());
  const disconnected = assert.rejects(result, {code: 'ECONNRESET'});
  req.destroy();
  await disconnected;
  const closed = once(server, 'close');
  const draining = server.drain();
  await closed;
  control.end('finish');
  await draining;
  const store = openStore(database);
  try { assert.equal(store.load(), '1'); } finally { store.close(); }
});

test('an idle worker is retired without requiring another page visit', {timeout: 5000}, async t => {
  const closed = Promise.withResolvers();
  const {send, open, server} = await service(t, {idleTimeoutMs: 100, log(entry) {
    if (entry.event === 'session_closed') closed.resolve();
  }});
  await server.probe();
  const token = await open('lee');
  await closed.promise;
  assert.equal((await send('/_hum', 'lee', token, {}, click)).status, 410);
});

test('closing a busy page does not interrupt its accepted event or admit another', async t => {
  const {server, start, send, open} = await service(t);
  const token = await open('lee');
  const started = once(server, 'request');
  const {req, result} = start('/_hum', 'lee', token);
  req.write(click.slice(0, 5));
  await started;
  assert.equal((await send('/_hum', 'lee', token, {}, click)).status, 429);
  const closing = once(server, 'request');
  const close = send('/_hum/close', 'lee', token);
  await closing;
  assert.equal((await send('/_hum', 'lee', token, {}, click)).status, 410);
  req.end(click.slice(5));
  assert.equal(JSON.parse((await result).text).revision, '1');
  assert.equal((await close).status, 204);
});
