import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as gateServer } from 'node:net';
import { createServer as humServer } from '../host/server.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createStreams } from '../host/streams.mjs';

const signal = () => AbortSignal.timeout(5000);
async function connect(t, origin, headers = {}) {
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/socket', {headers});
  t.after(() => ws.terminate());
  await once(ws, 'open', {signal: signal()});
  return ws;
}
function http(origin, path, headers = {}, method = 'GET', text) {
  return new Promise((resolve, reject) => {
    const req = request(origin + path, {method, headers, signal: signal()}, resolve);
    req.on('error', reject).on('upgrade', (_res, socket) => {
      socket.destroy();
      reject(new Error('Unexpected WebSocket upgrade'));
    });
    req.end(text);
  });
}
const upgrade = {Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'MDEyMzQ1Njc4OUFCQ0RFRg=='};
const events = {kind: 'events', status: 200, title: 'updates', body: ''};
const socketReply = {...events, kind: 'websocket'};
const publish = text => ({kind: 'publish', status: 204, title: 'updates', body: text});

// Exercise the adapter with real HTTP sockets, independently of the Rattle build.
async function listener(t, route) {
  const streams = createStreams();
  const dispatch = (req, res) => {
    Promise.resolve().then(() => route(req, res, streams)).catch(err => {
      res.writeHead(err.status ?? 500, {'Content-Type': 'text/plain'}).end(err.message);
    });
  };
  const server = createServer(dispatch);
  server.on('upgrade', (req, socket, head) => streams.upgrade(req, socket, head, dispatch));
  server.listen(0, '127.0.0.1');
  t.after(() => { streams.close(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  return {streams, origin: `http://127.0.0.1:${server.address().port}`};
}

async function body(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('denied upgrades preserve ordinary HTTP status, headers and complete body', async t => {
  const {origin} = await listener(t, (_req, res) => {
    res.setHeader('WWW-Authenticate', 'Bearer realm="Hum"');
    res.writeHead(401, {'Content-Type': 'application/json'}).end('{"error":"Access required"}');
  });
  const denial = await http(origin, '/socket', upgrade);
  assert.equal(denial.statusCode, 401);
  assert.equal(denial.headers['www-authenticate'], 'Bearer realm="Hum"');
  assert.equal(denial.headers.connection, 'close');
  assert.deepEqual(JSON.parse(await body(denial)), {error: 'Access required'});
});

test('a subscription route does not upgrade ordinary HTTP or invalid handshakes', async t => {
  const {origin} = await listener(t, (req, res, streams) => {
    res.setHeader('Cache-Control', 'no-store');
    return streams.reply(req, res, socketReply, {active: () => true});
  });
  const ordinary = await http(origin, '/socket');
  assert.equal(ordinary.statusCode, 426);
  assert.equal(ordinary.headers.upgrade, 'websocket');
  await body(ordinary);
  const malformed = await http(origin, '/socket', {...upgrade, 'Sec-WebSocket-Key': 'invalid'});
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.headers['cache-control'], 'no-store');
  assert.match(await body(malformed), /handshake/i);
});

test('revocation prevents the next delivery; shutdown releases WS and SSE clients', async t => {
  let revoked = false;
  const {origin, streams} = await listener(t, (req, res, streams) => streams.reply(req, res,
    req.url === '/events' ? events : socketReply,
    {active: () => !(revoked && req.headers.account === 'old'), submit: async text => {
      await (await streams.publication(publish(text), () => true))();
      return true;
    }}));
  const old = await connect(t, origin, {account: 'old'}), current = await connect(t, origin);
  const eventStream = await http(origin, '/events');
  eventStream.resume();
  const outcome = Promise.race([once(old, 'close', {signal: signal()}).then(() => 'closed'), once(old, 'message', {signal: signal()}).then(() => 'delivered')]);
  const delivered = once(current, 'message', {signal: signal()});
  revoked = true;
  current.send('new');
  assert.equal((await delivered)[0].toString(), 'new');
  assert.equal(await outcome, 'closed');
  const socketClosed = once(current, 'close', {signal: signal()});
  const streamClosed = once(eventStream.socket, 'close', {signal: AbortSignal.timeout(1500)});
  streams.close();
  await Promise.all([socketClosed, streamClosed]);
  const unavailable = await http(origin, '/events');
  assert.equal(unavailable.statusCode, 503);
  unavailable.resume();
});

test('a sender disconnect cannot suppress an accepted write for other subscribers', async t => {
  const gate = gateServer();
  gate.listen(0, '127.0.0.1');
  await once(gate, 'listening');
  t.after(() => gate.close());
  const server = humServer({command: process.execPath, args: ['-e', `
    console.log('http\\t1');
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const reply = output => console.log(JSON.stringify({allow:'', location:'', ...output}));
      if (line.startsWith('GET')) return reply(${JSON.stringify(socketReply)});
      require('node:net').connect(${gate.address().port}, '127.0.0.1').once('data', () =>
        reply({kind:'publish',status:204,title:'updates',body:line.split('\\t')[4]}));
    });
  `]});
  t.after(() => server.drain());
  await server.probe();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sender = await connect(t, origin), observer = await connect(t, origin);
  const received = once(observer, 'message', {signal: signal()});
  const entered = once(gate, 'connection', {signal: signal()});
  sender.send('accepted');
  const [control] = await entered;
  t.after(() => control.destroy());
  const closed = once(sender, 'close', {signal: signal()});
  sender.close();
  await closed;
  control.end('finish');
  assert.equal((await received)[0].toString(), 'accepted');
});

test('HTTP publishing isolates channels and frames multiline text as SSE data', async t => {
  const {origin} = await listener(t, async (req, res, streams) => {
    if (req.method === 'GET') return streams.reply(req, res, events, {active: () => true});
    const reply = {...publish(req.url === '/other' ? 'private' : 'first\r\nevent: still data\r'), title: req.url.slice(1)};
    await (await streams.publication(reply, () => true))();
    res.writeHead(204).end();
  });
  const feed = await http(origin, '/events');
  t.after(() => feed.destroy());
  const lines = createInterface({input: feed, crlfDelay: Infinity})[Symbol.asyncIterator]();
  // A publication to another channel must never become the first event here.
  for (const channel of ['other', 'updates']) {
    const result = await http(origin, '/' + channel, {}, 'POST');
    assert.equal(result.statusCode, 204);
    assert.equal(await body(result), '');
  }
  const data = [];
  for await (const line of lines) {
    if (line.startsWith(':')) continue;
    if (!line && data.length) break;
    if (line) data.push(line);
  }
  assert.deepEqual(data, ['data: first', 'data: event: still data', 'data: ']);
});

for (const [transport, payload, count] of [
  ['WS', 'x'.repeat(16384), 8], ['SSE', '\n'.repeat(16384), 2], ['WS', '', 65], ['SSE', '', 65],
]) test(`${transport} disconnects a stalled reader on ${payload ? 'framed bytes' : 'message count'}`, async t => {
  let blocked;
  const {origin, streams} = await listener(t, (req, res, streams) => {
    if (req.headers.slow) blocked = req.socket;
    return streams.reply(req, res, req.url === '/events' ? events : socketReply, {active: () => true});
  });
  if (transport === 'WS') await connect(t, origin, {slow: 'yes'});
  else (await http(origin, '/events', {slow: 'yes'})).resume();
  // Keep real writes outstanding without depending on OS TCP buffer sizes.
  blocked.cork();
  const disconnected = once(blocked, 'close', {signal: AbortSignal.timeout(1500)});
  for (let n = 0; n < count; n++) await (await streams.publication(publish(payload), () => true))();
  await disconnected;
  const healthy = await connect(t, origin);
  const next = once(healthy, 'message', {signal: signal()});
  await (await streams.publication(publish('still live'), () => true))();
  assert.equal((await next)[0].toString(), 'still live');
});

test('a queued publication cannot pass a WS credential check made before revocation', async t => {
  let blocked, allowed = true;
  const {origin, streams} = await listener(t, (req, res, streams) => {
    blocked = req.socket;
    return streams.reply(req, res, socketReply, {active: () => allowed});
  });
  const subscriber = await connect(t, origin), received = [];
  subscriber.on('message', b => received.push(b.toString()));
  const closed = once(subscriber, 'close', {signal: signal()});
  const commit = async body => (await streams.publication(publish(body), () => true))();
  blocked.cork();
  await commit('before revocation');
  await new Promise(resolve => setImmediate(resolve)); // Let the first, authorized write reach the cork.
  await commit('not authorized for delivery');
  allowed = false;
  blocked.uncork();
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(received, ['before revocation']);
});

test('a shared subscriber limit releases capacity after disconnect', async t => {
  let observeClose;
  const disconnected = new Promise(resolve => { observeClose = resolve; });
  const {origin} = await listener(t, (req, res, streams) => {
    if (req.headers.leaving) res.once('close', observeClose);
    return streams.reply(req, res, events, {active: () => true});
  });
  const clients = [];
  try {
    for (let i = 0; i < 32; i++) {
      const response = await http(origin, '/events', i === 31 ? {leaving: 'yes'} : {});
      assert.equal(response.statusCode, 200);
      clients.push(response);
    }
    const excess = await http(origin, '/events');
    assert.equal(excess.statusCode, 503);
    await body(excess);
    const released = clients.pop();
    released.destroy();
    await disconnected; // Wait for the server, not just the local client socket.
    const replacement = await http(origin, '/events');
    clients.push(replacement);
    assert.equal(replacement.statusCode, 200);
  } finally { for (const client of clients) client.destroy(); }
});

test('gateway authenticates upgrades and multicasts only Rattle-accepted text to both transports', async t => {
  const {serve} = await import('./serve.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hum-streams-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'writer', keys], {encoding: 'utf8'}).trim();
  const headers = {Authorization: `Bearer ${key}`};
  const consoleOrigin = 'https://console.example';
  const origin = await serve(t, 'gateway', undefined, {keys, corsOrigins: [consoleOrigin]});
  for (const [path, fields, status] of [
    ['/events', {}, 401], ['/socket', upgrade, 401],
    ['/events', {...headers, Origin: consoleOrigin}, 403],
    ['/socket', {...upgrade, ...headers, Origin: 'https://elsewhere.invalid'}, 403],
  ]) {
    const denied = await http(origin, path, fields);
    assert.equal(denied.statusCode, status);
    await body(denied);
  }
  const [sender, observer, rejected] = await Promise.all(Array.from({length: 3}, () => connect(t, origin, headers)));
  const feed = await http(origin, '/events', headers);
  t.after(() => feed.destroy());
  assert.match(feed.headers['content-type'], /^text\/event-stream\b/);
  const lines = createInterface({input: feed, crlfDelay: Infinity})[Symbol.asyncIterator]();
  const denied = once(rejected, 'close', {signal: signal()});
  const other = once(observer, 'message', {signal: signal()});
  rejected.send('x'.repeat(1025)); // Fits the transport; the gateway POST rejects it.
  assert.equal((await denied)[0], 1008);
  const accepted = once(sender, 'message', {signal: signal()});
  sender.send('hello\nid: still data');
  for (const result of await Promise.all([accepted, other])) assert.equal(result[0].toString(), 'hello\nid: still data');
  const data = [];
  for await (const line of lines) {
    if (line.startsWith(':')) continue;
    if (line === '' && data.length) break;
    if (line !== '') data.push(line);
  }
  assert.deepEqual(data, ['data: hello', 'data: id: still data']);
  feed.destroy();

  // Use the dedicated loopback hostname for an actual revocable browser session.
  const port = new URL(origin).port, host = `hum-${port}.localhost:${port}`;
  const local = {Host: host, Origin: `http://${host}`};
  const login = await http(origin, '/_hum/session', {...local, ...headers}, 'POST');
  assert.equal(login.statusCode, 204);
  await body(login);
  const session = {...local, Cookie: login.headers['set-cookie'][0].split(';')[0]};
  const browser = await connect(t, origin, session);
  const logout = await http(origin, '/_hum/session', session, 'DELETE');
  assert.equal(logout.statusCode, 204);
  await body(logout);
  const closed = once(browser, 'close', {signal: signal()});
  const next = once(observer, 'message', {signal: signal()});
  browser.send('not after logout');
  assert.equal((await closed)[0], 1008);
  const post = await http(origin, '/socket', {...headers, Origin: consoleOrigin, 'Content-Type': 'text/plain'}, 'POST', 'still online');
  assert.equal(post.statusCode, 204);
  await body(post);
  assert.equal((await next)[0].toString(), 'still online');
});
