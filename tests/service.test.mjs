import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openStore } from '../host/store.mjs';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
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
      return {status: res.statusCode, text, retry: res.headers['retry-after']};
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
  const {server, send, logs} = await service(t, {command: process.execPath, args: ['-e', `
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
  for (const value of ['private-worker-output', 'private-target', 'private-user'])
    assert.ok(!(failure.text + JSON.stringify(logs)).includes(value));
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
