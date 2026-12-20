import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';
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
  const {server} = await service(t, {command: '/bin/cat', args: [], frameTimeoutMs: 60});
  await assert.rejects(server.probe(), {status: 504});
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
