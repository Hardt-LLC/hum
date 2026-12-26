import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const request = (method, fields = '', path = '/api/count') => `${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${fields}\r\n`;
const close = 'Connection: close\r\n';

// Unlike fetch, this client cannot transparently reconnect for a second request.
async function connect(port, timeout = 3000) {
  const socket = createConnection({port, host});
  socket.setTimeout(timeout, () => socket.destroy(new Error('native socket timed out')));
  await once(socket, 'connect');
  let socketError;
  socket.on('error', e => { socketError = e; });
  const reader = socket[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function receive() {
    if (socketError) throw socketError;
    const {value, done} = await reader.next();
    if (socketError) throw socketError;
    if (!done) buffer = buffer.length ? Buffer.concat([buffer, value]) : value;
    return !done;
  }
  return {
    socket,
    async response(method) {
      let end;
      while ((end = buffer.indexOf('\r\n\r\n')) === -1) assert.ok(await receive(), 'EOF in response headers');
      const [line, ...fields] = buffer.toString('ascii', 0, end).split('\r\n');
      const match = /^HTTP\/1\.1 (\d{3}) /.exec(line);
      assert.ok(match, `expected a response on the same connection, got ${line}`);
      const status = Number(match[1]);
      const headers = new Map(fields.map(field => {
        const i = field.indexOf(':');
        assert.ok(i > 0);
        return [field.slice(0, i).toLowerCase(), field.slice(i + 1).trim()];
      }));
      const length = method === 'HEAD' || status === 204 || status === 304 ? 0 : Number(headers.get('content-length'));
      assert.ok(Number.isSafeInteger(length) && length >= 0, 'expected a self-delimited response');
      const start = end + 4;
      while (buffer.length < start + length) assert.ok(await receive(), 'EOF in response body');
      const body = buffer.toString('utf8', start, start + length);
      buffer = buffer.subarray(start + length);
      return {status, headers, body};
    },
    async eof() {
      assert.equal(buffer.length, 0, 'unexpected trailing response bytes');
      assert.equal(await receive(), false, 'server did not close after the last response');
    },
  };
}

async function exchange(port, method, fields = '', payload = '', path = '/api/count') {
  const client = await connect(port);
  try {
    client.socket.write(request(method, fields + close, path) + payload);
    const reply = await client.response(method);
    assert.equal(reply.headers.get('connection')?.toLowerCase(), 'close');
    await client.eof();
    return reply;
  } finally { client.socket.destroy(); }
}

async function availablePort() {
  const reservation = createServer();
  reservation.listen(0, host);
  await once(reservation, 'listening');
  const {port} = reservation.address();
  await new Promise((resolve, reject) => reservation.close(e => e ? reject(e) : resolve()));
  return port;
}

async function startNative(t, workers, example = 'native', store, postgres, pool, keys, readers, {ttl, rate, timing, burst} = {}) {
  const port = postgres?.port ?? await availablePort();
  // Host service settings must not change this native-only fixture. Preserve Docker's environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  if (workers !== undefined) env.HUM_NATIVE_WORKERS = String(workers);
  if (store !== undefined) env.HUM_NATIVE_STORE = store;
  if (postgres?.container) env.HUM_NATIVE_PG_TCP_CONTAINER = postgres.container;
  else if (postgres !== undefined) env.HUM_NATIVE_PG_SOCKET = postgres;
  if (pool !== undefined) env.HUM_NATIVE_PG_POOL = String(pool);
  if (readers !== undefined) env.HUM_NATIVE_PG_READERS = String(readers);
  if (burst !== undefined) env.HUM_NATIVE_PG_BURST = String(burst);
  if (keys !== undefined) env.HUM_NATIVE_KEYS = keys;
  if (ttl !== undefined) env.HUM_NATIVE_SESSION_TTL = String(ttl);
  if (rate !== undefined) env.HUM_NATIVE_RATE_LIMIT = String(rate);
  if (timing !== undefined) env.HUM_NATIVE_TIMING = String(timing);
  const child = spawn('./hum', ['native', `examples/${example}`, String(port)], {env, stdio: ['ignore', 'ignore', 'pipe']});
  let log = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-4096); });
  const stopped = once(child, 'close');
  t.after(async () => {
    child.kill('SIGTERM'); // The launcher execs docker run --rm --init; the signal reaches the app.
    await stopped;
  });
  const deadline = Date.now() + 20000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    try {
      const {status} = await exchange(port, 'HEAD', '', '', '/');
      assert.equal(status, keys === undefined ? 200 : 401);
      return port;
    } catch (e) {
      // Docker may publish the port just before the app has bound its listener.
      if (!['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(e.code) && e.message !== 'EOF in response headers') throw e;
      await delay(50);
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) await stopped;
  throw new Error(`Native listener did not start: ${log}`);
}

test('native counter over loopback TCP', {timeout: 75000}, async t => {
  const port = await startNative(t);
  const spoofed = 'X-Hum-User: alice\r\nX-Hum-Roles: operator\r\nAuthorization: Bearer unconfigured\r\n';
  assert.equal((await exchange(port, 'GET', spoofed, '', '/api/access/alice')).status, 403);

  await t.test('keeps the same socket across HEAD, pipelined OPTIONS, POST body and GET', async () => {
    const client = await connect(port);
    try {
      client.socket.write(request('HEAD'));
      const head = await client.response('HEAD');
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), '1');
      assert.notEqual(head.headers.get('connection')?.toLowerCase(), 'close');
      client.socket.write(request('OPTIONS') + request('POST', 'Content-Type: text/plain\r\nContent-Length: 3\r\n') + 'abc' +
        request('GET', 'Connection: keep-alive, ClOsE\r\n') + request('POST'));
      const options = await client.response('OPTIONS');
      assert.equal(options.status, 204);
      assert.match(options.headers.get('allow'), /POST/);
      const post = await client.response('POST');
      assert.deepEqual([post.status, post.body], [200, '1']);
      const get = await client.response('GET');
      assert.deepEqual([get.status, get.body, get.headers.get('connection')], [200, '1', 'close']);
      await client.eof();
      assert.equal((await exchange(port, 'GET')).body, '1', 'no further dispatch after Connection: close');
    } finally { client.socket.destroy(); }
  });

  await t.test('idle and incomplete requests do not block other clients or mix bodies and state', async () => {
    const initial = Number((await exchange(port, 'GET')).body);
    const idle = await connect(port, 8000);
    const slow = await connect(port, 8000);
    try {
      slow.socket.write(request('POST', 'Content-Type: application/json\r\nContent-Length: 4\r\n') + 'tr');
      const values = await Promise.all(Array.from({length: 8}, async () => {
        const reply = await exchange(port, 'POST');
        assert.equal(reply.status, 200);
        return Number(reply.body);
      }));
      assert.deepEqual(values.sort((a, b) => a - b), Array.from({length: 8}, (_, i) => initial + i + 1));
      slow.socket.write('ue' + request('GET', close));
      for (const method of ['POST', 'GET']) {
        const reply = await slow.response(method);
        assert.deepEqual([reply.status, Number(reply.body)], [200, initial + 9]);
      }
      await slow.eof();
    } finally { idle.socket.destroy(); slow.socket.destroy(); }
  });

  await t.test('a maximum body split after a pipelined request preserves the next frame', async () => {
    const client = await connect(port);
    try {
      const first = request('GET') + request('POST', 'Content-Type: TEXT/PLAIN\r\nContent-Length: 65536\r\n');
      client.socket.write(first + 'x'.repeat(8192 - first.length));
      const before = Number((await client.response('GET')).body);
      client.socket.write('y'.repeat(65536 - 8192 + first.length) + request('HEAD') + request('GET', close));
      assert.equal((await client.response('POST')).body, String(before + 1));
      assert.equal((await client.response('HEAD')).body, '');
      assert.equal((await client.response('GET')).body, String(before + 1));
      await client.eof();
    } finally { client.socket.destroy(); }
  });

  await t.test('rejects ambiguous, oversized and incomplete frames without changing application state', async () => {
    const before = (await exchange(port, 'GET')).body;
    for (const [fields, body, status, fin] of [
      ['Content-Length: 0\r\nContent-Length: 0\r\n', '', 400, false],
      ['Transfer-Encoding: chunked\r\n', '', 400, false],
      ['Content-Length: 65537\r\n', '', 413, false],
      [`X-Fill: ${'x'.repeat(8170)}\r\n`, '', 431, false],
      ['Content-Type: text/plain\r\nContent-Length: 1\r\n', Buffer.from([0xff]), 400, false],
      ['Content-Type: text/plain\r\nContent-Length: 4\r\n', 'ab', 400, true],
    ]) {
      const client = await connect(port);
      try {
        client.socket.write(request('POST', fields));
        if (fin) client.socket.end(body); else if (body.length) client.socket.write(body);
        const reply = await client.response('POST');
        assert.deepEqual([reply.status, reply.headers.get('connection')], [status, 'close']);
        await client.eof();
      } finally { client.socket.destroy(); }
    }
    const badHead = await exchange(port, 'HEAD', 'Content-Length: 1\r\n');
    assert.deepEqual([badHead.status, badHead.body], [400, '']);
    assert.equal((await exchange(port, 'GET')).body, before);
  });

  await t.test('expires an idle socket silently and a partial request with a closing 408', async () => {
    const idle = await connect(port, 9000);
    const partial = await connect(port, 9000);
    try {
      partial.socket.write('GET /api/count HTTP/1.1\r\nHost: local');
      const [, reply] = await Promise.all([idle.eof(), partial.response('GET')]);
      assert.deepEqual([reply.status, reply.headers.get('connection')], [408, 'close']);
      await partial.eof();
    } finally { idle.socket.destroy(); partial.socket.destroy(); }
  });

  await t.test('announces the final response at the keep-alive request limit', async () => {
    const client = await connect(port);
    try {
      client.socket.write(request('GET').repeat(128));
      for (let i = 1; i <= 128; i++) {
        const reply = await client.response('GET');
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get('connection') === 'close', i === 128);
      }
      await client.eof();
    } finally { client.socket.destroy(); }
  });
});

test('native workers serialize increments and publish them to every connected client', {timeout: 35000}, async t => {
  const port = await startNative(t, 4);
  const clients = [];
  try {
    // More than one worker's 16 slots: these acknowledged sockets cannot all belong to one worker.
    for (let i = 0; i < 20; i++) clients.push(await connect(port));
    for (const client of clients) client.socket.write(request('GET'));
    for (const client of clients) {
      const {status, body} = await client.response('GET');
      assert.deepEqual([status, body], [200, '0']);
    }
    for (const client of clients) client.socket.write(request('POST') + request('POST'));
    const replies = await Promise.all(clients.map(async client => {
      const a = await client.response('POST');
      const b = await client.response('POST');
      assert.deepEqual([a.status, b.status], [200, 200]);
      assert.ok(Number(a.body) < Number(b.body), 'pipelined mutations must retain socket order');
      return [Number(a.body), Number(b.body)];
    }));
    assert.deepEqual(replies.flat().sort((a, b) => a - b), Array.from({length: 40}, (_, i) => i + 1));
    for (const client of clients) client.socket.write(request('GET', close));
    for (const client of clients) {
      const {status, body} = await client.response('GET');
      assert.deepEqual([status, body], [200, '40']);
      await client.eof();
    }
    assert.equal((await exchange(port, 'GET')).body, '40');
  } finally { for (const client of clients) client.socket.destroy(); }
});

test('native task board serves its compiled stylesheet, forms and API on four workers', {timeout: 35000}, async t => {
  const port = await startNative(t, 4, 'server');
  const get = path => exchange(port, 'GET', '', '', path);
  const write = (method, path, media, body, origin = 'http://localhost') =>
    exchange(port, method, `Origin: ${origin}\r\nContent-Type: ${media}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`, body, path);
  const form = 'application/x-www-form-urlencoded', json = 'application/json';
  const home = await get('/');
  assert.match(home.body, /<link rel="stylesheet" href="\/app\.css">/);
  assert.match(home.body, /reset.*restart/i);
  assert.doesNotMatch(home.body, /saved in SQLite/i);
  assert.match(home.headers.get('content-security-policy'), /style-src 'self';/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  const css = await get('/app.css?v=1');
  assert.equal(css.status, 200);
  assert.equal(css.body, await readFile(new URL('../examples/server/app.css', import.meta.url), 'utf8'));
  assert.match(css.headers.get('content-type'), /^text\/css\b/);
  const head = await exchange(port, 'HEAD', '', '', '/app.css');
  assert.deepEqual([head.status, head.headers.get('content-type'), head.headers.get('content-length'), head.body],
    [200, css.headers.get('content-type'), String(Buffer.byteLength(css.body)), '']);
  const wrongMethod = await exchange(port, 'POST', '', '', '/app.css');
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /HEAD/);
  for (const [path, status] of [['/assets/app.css', 404], ['/foo/%2e%2e/app.css', 400], ['/app.css?x=%ff', 400]]) {
    assert.equal((await get(path)).status, status);
  }
  assert.equal((await exchange(port, 'GET', 'Origin: http://other.test\r\n', '', '/app.css')).status, 403);
  const docs = await get('/docs');
  assert.equal(docs.status, 200);
  assert.match(docs.body, /\/api\/tasks/);
  assert.ok(JSON.parse((await get('/openapi.json')).body).paths['/api/tasks/{id}'].patch);

  const [addedForm, addedJson] = await Promise.all([
    write('POST', '/tasks', form, 'title=Review+%26+ship'),
    write('POST', '/api/tasks', json, '{"title":"Check API"}'),
  ]);
  assert.deepEqual([addedForm.status, addedForm.headers.get('location')], [303, '/']);
  assert.equal(addedJson.status, 201);
  const apiTask = JSON.parse(addedJson.body);
  const all = JSON.parse((await get('/api/tasks')).body);
  const formTask = all.find(task => task.title === 'Review & ship');
  assert.equal(formTask.done, false);
  assert.notEqual(formTask.id, apiTask.id);
  const [updatedForm, updatedJson] = await Promise.all([
    write('POST', `/tasks/${apiTask.id}`, form, 'done=true'),
    write('PATCH', `/api/tasks/${formTask.id}`, json, '{"done":true}'),
  ]);
  assert.deepEqual([updatedForm.status, updatedForm.headers.get('location')], [303, '/']);
  assert.equal(updatedJson.status, 200);
  assert.deepEqual(JSON.parse(updatedJson.body), {...formTask, done: true});
  assert.equal((await write('PATCH', `/api/tasks/${apiTask.id}`, json, '{"done":false}', 'http://other.test')).status, 403);
  assert.equal((await write('POST', '/tasks', form, 'title=+')).status, 422);
  assert.equal((await write('POST', '/api/tasks', form, 'title=Wrong')).status, 415);
  assert.equal((await write('POST', '/api/tasks', 'Application/JSON; charset=latin1', '{"title":"Wrong charset"}')).status, 415);
  const done = JSON.parse((await get('/api/tasks?state=done')).body);
  for (const task of [apiTask, formTask]) assert.deepEqual(done.find(row => row.id === task.id), {...task, done: true});
  assert.deepEqual(JSON.parse((await get('/api/tasks')).body).map(task => task.id), all.map(task => task.id));
  assert.match((await get('/')).body, /Review &amp; ship/);
  const reopenForm = await write('POST', `/tasks/${apiTask.id}`, 'Application/X-WWW-Form-Urlencoded', 'done=false');
  assert.equal(reopenForm.status, 303);
  assert.deepEqual(JSON.parse((await get(`/api/tasks/${apiTask.id}`)).body), apiTask);
  const reopenJson = await write('PATCH', `/api/tasks/${formTask.id}`, 'Application/JSON; Charset=UTF-8', '{"done":false}');
  assert.equal(reopenJson.status, 200);
  assert.deepEqual(JSON.parse(reopenJson.body), formTask);
});

async function tempStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hum-native-store-'));
  t.after(() => rm(dir, {force: true, recursive: true}));
  return dir;
}

const bearer = key => `Authorization: Bearer ${key}\r\n`;

async function nativeKeys(t) {
  const path = join(await tempStore(t), 'keys');
  const token = () => randomBytes(32).toString('hex');
  const alice = token(), bot = token(), limitedBot = token();
  await writeFile(path, `alice - ${alice}\nrobot operator,moderator ${bot}\nrobot - ${limitedBot}\n`, {mode: 0o600});
  return {path, alice, bot, limitedBot};
}

const sessionPath = '/_hum/native/session';
const issueSession = async (port, key) => {
  const reply = await exchange(port, 'POST', bearer(key), '', sessionPath);
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.ok(!reply.headers.has('set-cookie'));
  const {token} = JSON.parse(reply.body);
  assert.ok(typeof token === 'string' && /^hs1_[a-f0-9]{64}$/.test(token), 'expected an opaque session credential');
  return token;
};

for (const workers of [1, 4]) test(`native session handles inherit only the issuing key and revoke on a live socket (${workers} workers)`, {timeout: 30000}, async t => {
  const {path, bot, limitedBot} = await nativeKeys(t);
  const port = await startNative(t, workers, 'native', undefined, undefined, undefined, path, undefined, {ttl: 60});
  const [operator, limited] = await Promise.all([issueSession(port, bot), issueSession(port, limitedBot)]);
  assert.ok(operator !== limited);
  const access = (key, owner) => exchange(port, 'GET', bearer(key), '', `/api/access/${owner}`);
  assert.equal((await access(limited, 'alice')).status, 403);
  assert.equal((await exchange(port, 'GET', bearer(bot), '', '/api/session')).status, 403);
  assert.equal((await exchange(port, 'GET', bearer(limited), '', '/api/session')).body, '"robot"');
  assert.equal((await exchange(port, 'POST', bearer(bot) + 'Content-Type: text/plain\r\nContent-Length: 1\r\n', 'x', sessionPath)).status, 400);
  assert.equal((await exchange(port, 'POST', bearer(bot), '', sessionPath + '?user=alice')).status, 400);
  assert.deepEqual(JSON.parse((await access(operator, 'alice')).body), {user:'robot', session:true});
  assert.equal((await exchange(port, 'POST', bearer(limited), '', sessionPath)).status, 403);
  assert.equal((await exchange(port, 'DELETE', bearer(bot), '', sessionPath)).status, 403);
  assert.equal((await exchange(port, 'GET', `Cookie: hum=${operator}\r\n`)).status, 401);
  assert.equal((await exchange(port, 'POST', bearer(bot) + 'Origin: http://other.test\r\n', '', sessionPath)).status, 403);
  const client = await connect(port);
  try {
    client.socket.write(request('DELETE', bearer(operator), sessionPath) + request('POST', bearer(operator)));
    assert.equal((await client.response('DELETE')).status, 204);
    assert.equal((await client.response('POST')).status, 401);
    await client.eof();
  } finally { client.socket.destroy(); }
  assert.equal((await exchange(port, 'GET', bearer(limited))).body, '0');
  assert.deepEqual(JSON.parse((await access(bot, 'alice')).body), {user:'robot', session:false});
});

test('a machine key can retire its handles without revoking a second key for the same user', {timeout: 30000}, async t => {
  const {path, bot, limitedBot} = await nativeKeys(t);
  const port = await startNative(t, 4, 'native', undefined, undefined, undefined, path, undefined, {ttl: 60, rate: 5});
  const [a, b, other] = await Promise.all([bot, bot, limitedBot].map(key => issueSession(port, key)));
  const all = '/_hum/native/sessions';
  assert.equal((await exchange(port, 'DELETE', bearer(a), '', all)).status, 403);
  assert.equal((await exchange(port, 'DELETE', bearer(bot), '', all + '?user=robot')).status, 400);
  assert.equal((await exchange(port, 'GET', bearer(b))).status, 200);
  assert.equal((await exchange(port, 'GET', bearer(bot))).status, 429);
  const client = await connect(port);
  try {
    client.socket.write(request('DELETE', bearer(bot), all) + request('POST', bearer(a)));
    assert.equal((await client.response('DELETE')).status, 204);
    assert.equal((await client.response('POST')).status, 401);
    await client.eof();
  } finally { client.socket.destroy(); }
  assert.equal((await exchange(port, 'GET', bearer(b))).status, 401);
  assert.equal((await exchange(port, 'DELETE', bearer(bot), '', all)).status, 204);
  assert.equal((await exchange(port, 'GET', bearer(bot))).status, 429, 'revocation must not reset the quota');
  assert.equal((await exchange(port, 'GET', bearer(other))).body, '0');
});

test('native session expiry is checked when a fragmented mutation completes', {timeout: 30000}, async t => {
  const {path, alice} = await nativeKeys(t);
  const port = await startNative(t, 2, 'native', undefined, undefined, undefined, path, undefined, {ttl: 1});
  const handle = await issueSession(port, alice);
  const client = await connect(port);
  try {
    client.socket.write(request('POST', bearer(handle) + 'Content-Length: 2\r\nContent-Type: text/plain\r\n') + 'x');
    await delay(1150);
    client.socket.write('y');
    assert.equal((await client.response('POST')).status, 401);
    assert.equal((await exchange(port, 'GET', bearer(alice))).body, '0');
  } finally { client.socket.destroy(); }
});

test('native session capacity rejects rather than evicting and revoke frees a slot', {timeout: 30000}, async t => {
  const {path, alice, bot} = await nativeKeys(t);
  const port = await startNative(t, 4, 'native', undefined, undefined, undefined, path, undefined, {ttl: 60});
  const issued = await Promise.all(Array.from({length: 10}, () => exchange(port, 'POST', bearer(alice), '', sessionPath)));
  assert.deepEqual(issued.map(r => r.status).sort(), [201,201,201,201,201,201,201,201,429,429]);
  const handles = issued.filter(r => r.status === 201).map(r => JSON.parse(r.body).token);
  assert.equal(new Set(handles).size, 8);
  for (const handle of handles) assert.equal((await exchange(port, 'GET', bearer(handle))).status, 200);
  assert.equal((await exchange(port, 'DELETE', bearer(handles[0]), '', sessionPath)).status, 204);
  await issueSession(port, alice);
  await issueSession(port, bot);
});

test('only a valid session revocation bypasses an exhausted native key quota', {timeout: 30000}, async t => {
  const {path, alice} = await nativeKeys(t);
  const port = await startNative(t, 2, 'native', undefined, undefined, undefined, path, undefined, {ttl: 60, rate: 4});
  const handle = await issueSession(port, alice);
  assert.equal((await exchange(port, 'DELETE', bearer(alice), '', sessionPath)).status, 403);
  assert.equal((await exchange(port, 'POST', bearer(alice), '', sessionPath + '?user=alice')).status, 400);
  assert.equal((await exchange(port, 'POST', bearer(alice) + 'Content-Type: text/plain\r\nContent-Length: 1\r\n', 'x', sessionPath)).status, 400);
  assert.equal((await exchange(port, 'GET', bearer(handle))).status, 429);
  assert.equal((await exchange(port, 'DELETE', bearer(handle), '', sessionPath + '?invalid')).status, 429);
  assert.equal((await exchange(port, 'DELETE', bearer(alice), '', sessionPath)).status, 429);
  const client = await connect(port);
  try {
    client.socket.write(request('POST', bearer(handle) + 'Content-Length: 1\r\nContent-Type: text/plain\r\n') + 'x' +
      request('DELETE', bearer(handle), sessionPath) + request('GET', bearer(handle)));
    assert.equal((await client.response('POST')).status, 429);
    assert.equal((await client.response('DELETE')).status, 204);
    assert.equal((await client.response('GET')).status, 401);
    await client.eof();
  } finally { client.socket.destroy(); }
  assert.equal((await exchange(port, 'GET', bearer(handle))).status, 401);
});

test('native rate limit is atomic across machine key and sessions before mutation', {timeout: 30000}, async t => {
  const {path, bot, limitedBot} = await nativeKeys(t);
  const port = await startNative(t, 4, 'native', undefined, undefined, undefined, path, undefined, {ttl: 60, rate: 5});
  const tokens = [bot, await issueSession(port, bot), await issueSession(port, bot)];
  const replies = await Promise.all(Array.from({length: 12}, (_, i) => exchange(port, 'POST', bearer(tokens[i % 3]))));
  assert.deepEqual(replies.map(r => r.status).sort(), [200,200,200,429,429,429,429,429,429,429,429,429]);
  assert.equal((await exchange(port, 'GET', bearer(limitedBot))).body, '3', 'distinct key for the same user has its own bucket');
  assert.equal((await exchange(port, 'DELETE', bearer(tokens[1]), '', sessionPath)).status, 204, 'quota exhaustion must not prevent revocation');
  assert.equal((await exchange(port, 'POST', bearer(tokens[1]))).status, 401);
});

for (const workers of [1, 4]) test(`native bearer keys bind each request to its own principal (${workers} workers)`, {timeout: 25000}, async t => {
  const {path, alice, bot, limitedBot} = await nativeKeys(t);
  const port = await startNative(t, workers, 'native', undefined, undefined, undefined, path);
  const spoof = 'X-Hum-User: robot\r\nX-Hum-Roles: operator\r\nCookie: hum=session\r\n';
  assert.equal((await exchange(port, 'POST', bearer(alice), '', sessionPath)).status, 404, 'sessions require explicit opt-in');
  for (const fields of [spoof, bearer(alice.slice(1)), bearer(alice + '0'), bearer('a'.repeat(1024)),
    bearer(alice) + bearer(alice), bearer(alice) + bearer(bot), `Authorization: Basic ${alice}\r\n`,
    `Authorization: Bearer \t${alice}\r\n`,
    bearer(alice.slice(0, -1) + (alice.endsWith('0') ? '1' : '0'))]) {
    const denied = await exchange(port, 'POST', fields);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get('www-authenticate'), /^Bearer\b/);
    assert.ok(!denied.body.includes(alice) && !denied.body.includes(bot));
  }
  assert.equal((await exchange(port, 'GET', bearer(alice))).body, '0');
  assert.equal((await exchange(port, 'GET', `Authorization: bEaReR   ${alice}\r\n`, '', '/api/access/alice')).status, 200);
  assert.equal((await exchange(port, 'GET', bearer(alice) + spoof, '', '/api/access/robot')).status, 403);
  assert.equal((await exchange(port, 'GET', bearer(limitedBot), '', '/api/access/alice')).status, 403,
    'two keys for the same user must not combine their roles');
  assert.equal((await exchange(port, 'POST', 'Content-Type: text/plain\r\nContent-Length: 40\r\n')).status, 401,
    'an unauthenticated request need not finish sending its body');
  assert.equal((await exchange(port, 'GET', bearer(bot) + 'Origin: http://other.test\r\n')).status, 403);
  const limits = key => exchange(port, 'GET', bearer(key), '', '/api/limits');
  const admitted = await limits(bot);
  assert.deepEqual(JSON.parse(admitted.body), {min:0, max:4294967295});
  // A cached response must not confer the operator role on another key for the same user.
  assert.equal((await limits(limitedBot)).status, 403);
  const burst = await Promise.all(Array.from({length: 6}, () => limits(bot)));
  assert.deepEqual(burst.map(r => r.status).sort(), [200, 429, 429, 429, 429, 429]);
  assert.equal(burst.find(r => r.status === 200).body, admitted.body);
  const client = await connect(port);
  try {
    client.socket.write(request('GET', bearer(alice) + spoof, '/api/access/alice') +
      request('GET', bearer(bot), '/api/access/alice') + request('HEAD', '', '/api/count') + request('POST', bearer(bot)));
    for (const user of ['alice', 'robot']) {
      const reply = await client.response('GET');
      assert.equal(reply.status, 200);
      assert.deepEqual(JSON.parse(reply.body), {user, session: false});
      assert.ok(!reply.headers.has('set-cookie'));
    }
    const denied = await client.response('HEAD');
    assert.deepEqual([denied.status, denied.body], [401, '']);
    await client.eof();
    assert.equal((await exchange(port, 'GET', bearer(alice))).body, '0');
  } finally { client.socket.destroy(); }
});

test('native bearer gate covers snapshot reads, writes, route discovery and the stylesheet', {timeout: 25000}, async t => {
  const keys = await nativeKeys(t), dir = await tempStore(t);
  const port = await startNative(t, 4, 'server', dir, undefined, undefined, keys.path, undefined, {rate: 4});
  const before = await readFile(join(dir, 'snapshot.json'), 'utf8');
  for (const [method, path] of [['GET', '/app.css?v=1'], ['HEAD', '/docs'], ['OPTIONS', '/api/tasks'],
    ['POST', '/api/tasks'], ['PATCH', '/api/tasks/1'], ['DELETE', '/missing']]) {
    const reply = await exchange(port, method, '', '', path);
    assert.equal(reply.status, 401);
    assert.ok(!reply.headers.has('allow'));
  }
  assert.equal(await readFile(join(dir, 'snapshot.json'), 'utf8'), before);
  const home = await exchange(port, 'GET', bearer(keys.alice), '', '/');
  assert.match(home.body, /Signed in as alice/);
  assert.doesNotMatch(home.body, /Sign out/);
  assert.equal((await exchange(port, 'HEAD', bearer(keys.alice), '', '/app.css')).status, 200);
  assert.equal((await exchange(port, 'OPTIONS', bearer(keys.alice), '', '/api/tasks')).status, 204);
  const body = 'title=Stored+with+a+key';
  const fields = bearer(keys.alice) + `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\n`;
  assert.equal((await exchange(port, 'POST', fields, body, '/tasks')).status, 303);
  const saved = await readFile(join(dir, 'snapshot.json'), 'utf8');
  assert.ok(JSON.parse(saved).tasks.some(task => task.title === 'Stored with a key'));
  assert.equal((await exchange(port, 'POST', fields, body, '/tasks')).status, 429);
  assert.equal(await readFile(join(dir, 'snapshot.json'), 'utf8'), saved);
  assert.equal((await exchange(port, 'POST', bearer(keys.bot), '', sessionPath)).status, 404, 'rate limits alone do not enable sessions');
});

test('a cached executable without native key support cannot start a keyed listener', async t => {
  const {path} = await nativeKeys(t), root = await tempStore(t);
  await copyFile('hum', join(root, 'hum'));
  await mkdir(join(root, '.hum/bin/app'), {recursive:true});
  await copyFile('.hum/bin/examples/counter/counter', join(root, '.hum/bin/app/app'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  await assert.rejects(promisify(execFile)('./hum', ['native'], {
    cwd:root, env:{...env, HUM_NATIVE_KEYS:path}, timeout:10000,
  }), e => e.code === 2 && /rebuild/i.test(e.stderr) && !/Experimental native HTTP/.test(e.stderr));
});

test('invalid or exposed native key files never start a fresh snapshot', {timeout: 45000}, async t => {
  const {path, alice} = await nativeKeys(t), dir = await tempStore(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  const reject = async file => {
    // A failed launcher has no readiness endpoint. Observe its actual exit, not a Docker port-forward timeout.
    await assert.rejects(promisify(execFile)('./hum', ['native', 'examples/server', String(await availablePort())], {
      env:{...env, HUM_NATIVE_STORE:dir, HUM_NATIVE_KEYS:file}, timeout:10000,
    }), e => !e.killed && e.code > 0 && /HUM_NATIVE_KEYS|native key file/i.test(e.stderr) && !e.stderr.includes(alice));
    await assert.rejects(readFile(join(dir, 'snapshot.json')), {code: 'ENOENT'});
  };
  await symlink(path, path + '.link');
  await reject(path + '.link');
  await chmod(path, 0o644);
  await reject(path);
  await chmod(path, 0o600);
  await link(path, path + '.other');
  await reject(path);
  await rm(path + '.other');
  if (process.platform === 'darwin') {
    await promisify(execFile)('/bin/chmod', ['+a', 'everyone allow read', path]);
    await reject(path);
    await promisify(execFile)('/bin/chmod', ['-N', path]);
  }
  for (const text of ['', 'x'.repeat(16385), `alice ${alice}\n`, `alice operator ${alice}\nrobot - ${alice}\n`]) {
    await writeFile(path, text);
    await reject(path);
  }
});

const docker = promisify(execFile);

test('native PostgreSQL requires an explicit loopback binding and reconnects over the same TCP transport', {
  skip: !process.env.HUM_TEST_NATIVE_PG, timeout: 50000,
}, async t => {
  const run = async (...args) => (await docker('docker', args)).stdout.trim();
  const pg = await run('run', '-d', '-p', '127.0.0.1::4317', '-e', 'POSTGRES_PASSWORD=disposable',
    '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256', 'postgres:17-alpine', '-c', 'listen_addresses=127.0.0.1');
  t.after(() => run('rm', '-fv', pg));
  const port = Number((await run('port', pg, '4317/tcp')).split(':')[1]);
  await run('exec', pg, 'timeout', '25', 'sh', '-c', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -qh 127.0.0.1; do sleep .1; done');
  const sql = (...args) => run('exec', pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args);
  const db = command => sql('-d', 'hum', '-c', command);
  await sql('-c', 'CREATE ROLE hum LOGIN', '-c', 'CREATE DATABASE hum OWNER hum');
  // A mismatched host port can belong to another service. Check the launcher
  // directly rather than sending readiness probes to a listener we don't own.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUM_')));
  const refused = requested => docker('./hum', ['native', 'examples/api', String(requested)], {
    env: {...clean, HUM_NATIVE_PG_TCP_CONTAINER:pg}, timeout:10000,
  });
  await assert.rejects(refused(port === 4317 ? 4316 : 4317), e => e.code === 2 && /publish/i.test(e.stderr));
  await assert.rejects(refused(port), e => /connection or migration failed/i.test(e.stderr));
  assert.equal(await db("SELECT to_regclass('public.hum_migrations')"), '');
  await run('exec', '-u', 'postgres', pg, 'sh', '-ec',
    'sed -i "1i host hum hum 127.0.0.1/32 trust" "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"');
  await t.test('split readers and writers never use a Unix session', async t => {
    assert.equal(await startNative(t, 8, 'api', undefined, {container:pg, port}, 3, undefined, 2), port);
    const activity = "FROM pg_stat_activity WHERE datname='hum' AND usename='hum'";
    const labels = `SELECT application_name,host(client_addr),count(*) ${activity} GROUP BY 1,2 ORDER BY 1`;
    const expected = 'hum-native-reader|127.0.0.1|2\nhum-native-writer|127.0.0.1|1';
    assert.equal(await db(labels), expected);
    const write = (key, text = 'Saved over TCP') => {
      const body = JSON.stringify({body:text});
      return exchange(port, 'POST', `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`, body, '/records/' + key);
    };
    const writes = await Promise.all(Array.from({length:16}, (_, i) => write('note' + i)));
    assert.ok(writes.every(reply => reply.status === 201));
    assert.ok(writes.every(reply => !reply.headers.has('server-timing') && !reply.headers.has('hum-pool-handoff-us')), 'timing requires explicit opt-in');
    // The same writer reuses a Parse/Bind layout, never the previous
    // parameter bytes or length. Check both sides of a rejected transaction.
    const wide = '雪?'.repeat(32);
    assert.equal((await write('wide', wide)).status, 201);
    assert.equal((await write('wide', 'do not overwrite')).status, 409);
    assert.equal((await write('x', 'é')).status, 201);
    assert.equal(JSON.parse((await exchange(port, 'GET', '', '', '/records/wide')).body).body, wide);
    assert.equal(JSON.parse((await exchange(port, 'GET', '', '', '/records/x')).body).body, 'é');
    assert.equal(await db(`SELECT pg_terminate_backend(pid,2000) ${activity} AND application_name='hum-native-writer'`), 't');
    assert.equal((await write('unknown')).status, 503);
    assert.equal((await write('later')).status, 201);
    assert.equal((await exchange(port, 'GET', '', '', '/records/unknown')).status, 404);
    assert.equal(JSON.parse((await exchange(port, 'GET', '', '', '/records/later')).body).body, 'Saved over TCP');
    assert.equal(await db(labels), expected);
  });
  await t.test('drain finishes an admitted transaction but never dispatches its pipelined successor', async t => {
    const app = spawn('./hum', ['native', 'examples/api', String(port)], {
      env:{...clean, HUM_NATIVE_PG_TCP_CONTAINER:pg, HUM_NATIVE_WORKERS:'2', HUM_NATIVE_CONTROL:'1'},
      stdio:['ignore', 'ignore', 'pipe'],
    });
    const stopped = once(app, 'close');
    t.after(async () => { app.kill('SIGTERM'); await stopped; });
    const lines = createInterface({input: app.stderr})[Symbol.asyncIterator]();
    const event = async state => {
      for (;;) {
        const {value, done} = await lines.next();
        assert.ok(!done, `missing native ${state} event`);
        if (!value.startsWith('{')) continue;
        const record = JSON.parse(value);
        assert.equal(record.state, state);
        return record;
      }
    };
    await event('ready');
    const lock = spawn('docker', ['exec', '-i', pg, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', 'hum']);
    t.after(() => lock.stdin.end());
    lock.stdin.write("BEGIN; LOCK TABLE hum_records IN ACCESS EXCLUSIVE MODE; SELECT 'locked';\n");
    assert.equal(String((await once(lock.stdout, 'data'))[0]).trim(), 'locked');
    const client = await connect(port, 7000);
    t.after(() => client.socket.destroy());
    const body = '{"body":"keep"}';
    const post = key => request('POST', `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`, `/records/${key}`) + body;
    client.socket.write(post('inflight') + post('queued'));
    // Synchronize on the real blocked SQL statement, not an arbitrary delay.
    await db(`DO $$ BEGIN FOR attempt IN 1..100 LOOP
      IF EXISTS (SELECT 1 FROM pg_locks WHERE relation='hum_records'::regclass AND NOT granted) THEN RETURN; END IF;
      PERFORM pg_sleep(0.01); END LOOP; RAISE EXCEPTION 'no blocked statement'; END $$`);
    app.kill('SIGTERM');
    assert.equal((await event('draining')).in_flight, 1);
    lock.stdin.end('ROLLBACK;\n');
    const reply = await client.response('POST');
    assert.deepEqual([reply.status, reply.headers.get('connection')], [201, 'close']);
    await client.eof();
    const final = await event('stopped');
    assert.deepEqual([final.dispatched, final.completed, final.in_flight], [1, 1, 0]);
    assert.equal((await stopped)[0], 0);
    assert.equal(await db("SELECT record_key FROM hum_records WHERE record_key IN ('inflight', 'queued')"), 'inflight');
  });
});

test('the native launcher refuses ambiguous storage and hosted identity modes before publishing', async () => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUM_')));
  for (const settings of [{HUM_AUTH_MODE:'local-oidc'}, {HUM_NATIVE_PG_TCP_CONTAINER:''}, {HUM_VISITS:'1'}, {HUM_PRE_DRAIN_MS:'5000'},
    {HUM_NATIVE_SESSION_TTL:'30'}, {HUM_NATIVE_RATE_LIMIT:'4'}, {HUM_NATIVE_TIMING:'1'},
    {HUM_NATIVE_CONTROL:'0'}, {HUM_NATIVE_MAX_BODY:'65537'}, {HUM_NATIVE_MAX_BODY:''},
    {HUM_NATIVE_MAX_REQUESTS:'129'}, {HUM_NATIVE_MAX_REQUESTS:'01'},
    {HUM_NATIVE_PG_BURST:'1'}, {HUM_INSTANCE_ID:'east-01'}, {HUM_MIGRATIONS_COMPAT:'/tmp/next.json'},
    {HUM_NATIVE_TIMING:'yes', HUM_NATIVE_PG_TCP_CONTAINER:'pg'},
    {HUM_NATIVE_PG_TCP_CONTAINER:'pg', HUM_NATIVE_PG_SOCKET:'other'}, {HUM_NATIVE_PG_TCP_CONTAINER:'pg', HUM_NATIVE_STORE:'/data'},
    {HUM_NATIVE_PG_TUNNEL:''}, {HUM_NATIVE_PG_TUNNEL:'one', HUM_NATIVE_PG_SOCKET:'other'},
    {HUM_NATIVE_PG_TUNNEL:'one', HUM_NATIVE_PG_TCP_CONTAINER:'pg'}, {HUM_OTLP_TRACES_URL:'http://127.0.0.1:4318/v1/traces'}]) {
    await assert.rejects(docker('./hum', ['native', 'examples/api'], {env:{...clean, ...settings}, timeout:5000}),
      e => e.code === 2 && !e.stderr.includes('Experimental native HTTP'));
  }
});

test('native PostgreSQL binds text, rolls back refused moves and checks history before listening', {
  skip: !process.env.HUM_TEST_NATIVE_PG, timeout: 60000,
}, async t => {
  // Own both the socket volume and the server; no credentials, TCP or existing databases.
  const run = async (...args) => (await docker('docker', args)).stdout.trim();
  const socket = await run('volume', 'create');
  let pg;
  t.after(async () => {
    if (pg) await run('rm', '-fv', pg);
    await run('volume', 'rm', socket);
  });
  pg = await run('run', '-d', '--network', 'none', '-v', `${socket}:/var/run/postgresql`,
    '-e', 'POSTGRES_PASSWORD=disposable', 'postgres:17-alpine', '-c', 'listen_addresses=');
  const sql = (...args) => run('exec', pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args);
  await run('exec', pg, 'timeout', '25', 'sh', '-c', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q; do sleep .1; done');
  await sql('-c', 'CREATE ROLE hum LOGIN', '-c', 'CREATE DATABASE hum OWNER hum');
  const db = command => sql('-d', 'hum', '-c', command);
  // Stop all native listeners before the parent removes the socket volume.
  await t.test('native migration status is read-only and apply is idempotent', async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUM_')));
    env.HUM_NATIVE_PG_SOCKET = socket;
    const migrate = (...flags) => docker('./hum', ['migrate','--native','examples/api',...flags], {env});
    assert.match((await migrate('--status')).stdout, /pending\thum-records-v1/);
    assert.deepEqual(JSON.parse((await migrate('--plan')).stdout), {applied:0, pending:JSON.parse((await migrate('--manifest')).stdout)});
    await assert.rejects(migrate('--check'), {code:2});
    assert.equal(await db("SELECT to_regclass('public.hum_migrations')"), '');
    await migrate();
    await migrate();
    assert.match((await migrate('--check')).stdout, /1 applied, 0 pending/);
    assert.deepEqual(JSON.parse((await migrate('--plan')).stdout), {applied:1, pending:[]});
    assert.equal(await db('SELECT id FROM hum_migrations'), 'hum-records-v1');
  });
  await t.test('native sessions denied by quota cannot create SQL records', async t => {
    const {path, bot} = await nativeKeys(t);
    const port = await startNative(t, 4, 'api', undefined, socket, 1, path, undefined, {ttl: 60, rate: 1});
    const handle = await issueSession(port, bot);
    const body = '{"body":"quota test"}';
    const fields = bearer(handle) + `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`;
    assert.equal((await exchange(port, 'POST', fields, body, '/records/denied')).status, 429);
    assert.equal(await db("SELECT count(*) FROM hum_records WHERE record_key='denied'"), '0');
  });
  await t.test('a pooled session re-infers text after an integer column becomes text', async t => {
    const port = await startNative(t, 1, 'api', undefined, socket, 1);
    const insert = key => exchange(port, 'POST', 'Content-Type: application/json\r\nContent-Length: 14\r\n',
      '{"body":"007"}', '/records/' + key);
    const session = "SELECT pid FROM pg_stat_activity WHERE application_name='hum-native'";
    const pid = await db(session);
    assert.match(pid, /^\d+$/);
    try {
      await db('ALTER TABLE hum_records ALTER COLUMN body TYPE integer USING body::integer');
      assert.equal((await insert('before')).status, 201);
      await db('ALTER TABLE hum_records ALTER COLUMN body TYPE text');
      assert.equal((await insert('after')).status, 201);
      assert.equal(await db('SELECT body FROM hum_records ORDER BY record_key'), '007\n7');
      assert.equal(await db(session), pid);
    } finally {
      await db('DELETE FROM hum_records; ALTER TABLE hum_records ALTER COLUMN body TYPE text');
    }
  });
  await t.test('pool sizes are bounded by the HTTP worker count and require PostgreSQL', async t => {
    await assert.rejects(startNative(t, 2, 'api', undefined, socket, 3), /pool/i);
    await assert.rejects(startNative(t, 2, 'native', undefined, undefined, 1), /pool/i);
    for (const [pool, readers] of [[undefined, 1], [2, 0], [2, 2], [2, 3], [2, '01']]) {
      await assert.rejects(startNative(t, 4, 'api', undefined, socket, pool, undefined, readers), /PG_READERS/);
    }
    for (const burst of [0, 2, 3, '', '01', '-1']) {
      await assert.rejects(startNative(t, 4, 'api', undefined, socket, 3, undefined, 2, {burst}), /PG_BURST/);
    }
  });
  await t.test('a flexible session can commit a second write, reconnect and never consume the last reader', async t => {
    const port = await startNative(t, 6, 'api', undefined, socket, 3, undefined, 2, {burst:1, timing:1});
    const sessions = "FROM pg_stat_activity WHERE datname='hum' AND application_name LIKE 'hum-native-%'";
    const roles = () => db(`SELECT application_name,count(*) ${sessions} GROUP BY 1 ORDER BY 1`);
    const split = 'hum-native-flex|1\nhum-native-reader|1\nhum-native-writer|1';
    assert.equal(await roles(), split);
    const body = '{"body":"held"}';
    const fields = `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`;
    await db(`CREATE FUNCTION hold_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.record_key LIKE 'hold%' THEN PERFORM pg_sleep(30); END IF; RETURN NEW; END; $$;
      CREATE CONSTRAINT TRIGGER hold_insert AFTER INSERT ON hum_records DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION hold_insert()`);
    const hold = async (client, role) => {
      client.socket.write(request('POST', fields + close, '/records/hold' + role) + body);
      const until = Date.now() + 3000;
      let pid;
      while (!(pid = await db(`SELECT pid ${sessions} AND application_name='hum-native-${role}' AND wait_event='PgSleep' AND query='COMMIT'`)) && Date.now() < until) await delay(25);
      assert.match(pid, /^\d+$/);
      return pid;
    };
    const writer = await connect(port, 10000), flexible = await connect(port, 10000);
    try {
      const first = await hold(writer, 'writer');
      const second = await hold(flexible, 'flex');
      assert.equal((await exchange(port, 'GET', '', '', '/records/holdflex')).status, 404);
      await db(`SELECT pg_terminate_backend(${second}, 2000)`);
      assert.equal((await flexible.response('POST')).status, 503);
      const next = await exchange(port, 'POST', fields, body, '/records/recovered');
      assert.equal(next.status, 201);
      assert.match(next.headers.get('server-timing'), /commit;dur=/);
      assert.equal(await roles(), split);
      assert.equal(await db(`SELECT count(*) ${sessions} AND pid=${first} AND wait_event='PgSleep'`), '1');
      await db(`SELECT pg_cancel_backend(${first})`);
      assert.equal((await writer.response('POST')).status, 500);
      assert.equal(await db('SELECT record_key FROM hum_records'), 'recovered');
    } finally {
      writer.socket.destroy(); flexible.socket.destroy();
      await db('DROP TRIGGER hold_insert ON hum_records; DROP FUNCTION hold_insert(); DELETE FROM hum_records');
    }
  });
  await t.test('a vacant writer does not strand idle flex sessions when new logins fail', async t => {
    const port = await startNative(t, 4, 'api', undefined, socket, 4, undefined, 3, {burst:2});
    const activity = "FROM pg_stat_activity WHERE datname='hum' AND application_name LIKE 'hum-native-%'";
    const body = '{"body":"stored once"}';
    const write = key => exchange(port, 'POST', `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`, body, '/records/' + key);
    try {
      await db('ALTER ROLE hum NOLOGIN');
      assert.equal(await db(`SELECT pg_terminate_backend(pid,2000) ${activity} AND application_name='hum-native-writer'`), 't');
      assert.equal((await write('interrupted')).status, 503); // Never replay a lost request.
      for (const key of ['first','second']) assert.equal((await write(key)).status, 201);
      assert.equal(await db(`SELECT count(*) ${activity}`), '3');
      assert.equal(await db('SELECT record_key FROM hum_records ORDER BY 1'), 'first\nsecond');
    } finally { await db('ALTER ROLE hum LOGIN; DELETE FROM hum_records'); }
  });
  await t.test('concurrent updates, rollback and immutable history', async t => {
    const start = pool => startNative(t, 4, 'api', undefined, socket, pool);
    const sessions = "SELECT count(*) FROM pg_stat_activity WHERE application_name='hum-native'";
    const port = await start(2);
    assert.equal(await db(sessions), '2');
    const send = (path, method, fields) => {
      const body = JSON.stringify(fields);
      return exchange(port, method, `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`, body, path);
    };
    const text = "A '?' and a ; — café\nline two";
    assert.equal((await send('/records/a', 'POST', {body: text})).status, 201);
    assert.equal((await send('/records/b', 'POST', {body: 'occupied'})).status, 201);
    assert.equal((await send('/records/a/move/b', 'POST', {revision: 1})).status, 409);
    assert.equal(await db("SELECT body FROM hum_records WHERE record_key='a'"), text);
    const writes = await Promise.all(Array.from({length: 12}, (_, i) => send('/records/a', 'PUT', {revision: 1, body: `edit ${i}`})));
    assert.deepEqual(writes.map(r => r.status).sort(), [200, ...Array(11).fill(409)]);
    const saved = {key: 'a', revision: 2, body: `edit ${writes.findIndex(r => r.status === 200)}`};
    assert.equal(await db(sessions + " AND state='idle'"), '2');
    assert.equal((await send('/records/a/move/c', 'POST', {revision: 1})).status, 409);
    await crashNative(port);
    const next = await start();
    assert.equal(await db(sessions), '4', 'without an explicit pool every worker has its own session');
    assert.deepEqual(JSON.parse((await exchange(next, 'GET', '', '', '/records/a')).body), saved);
    await db("UPDATE hum_migrations SET sql = sql || ' ' WHERE step=1");
    await assert.rejects(start(), /migration/i);
    assert.equal(await db('SELECT count(*) FROM hum_records'), '2');
  });
  await sql('-c', 'ALTER DATABASE hum RENAME TO records', '-c', 'CREATE DATABASE hum OWNER hum');
  await t.test('Dispatch serves CSS, HTML and a JSON API from the same transaction history', async t => {
    const port = await startNative(t, 4, 'dispatch', undefined, socket, 1, undefined, undefined, {timing:1});
    const metric = (reply, stage) => {
      const fields = reply.headers.get('server-timing').split(', ');
      const item = fields.find(field => field.startsWith(stage + ';dur='));
      assert.match(item, /^[a-z]+;dur=\d+\.\d{3}$/);
      return Number(item.split('=')[1]);
    };
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HUM_')));
    env.HUM_NATIVE_PG_SOCKET = socket;
    const check = () => docker('./hum', ['migrate', '--native', 'examples/dispatch', '--check'], {env});
    assert.match((await check()).stdout, /0 pending/);
    await db("UPDATE hum_migrations SET sql = sql || ' ' WHERE step = (SELECT MAX(step) FROM hum_migrations)");
    try { await assert.rejects(check(), /migration history/i); }
    finally { await db('UPDATE hum_migrations SET sql = left(sql, -1) WHERE step = (SELECT MAX(step) FROM hum_migrations)'); }
    assert.equal((await exchange(port, 'GET', '', '', '/app.css')).body, await readFile('examples/dispatch/app.css', 'utf8'));
    const note = 'body=Check+%3Cgate%3E';
    const fields = `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${note.length}\r\n`;
    assert.equal((await exchange(port, 'POST', fields, note, '/notes')).status, 303);
    assert.match((await exchange(port, 'GET', '', '', '/')).body, /Check &lt;gate&gt;/);
    const baseline = JSON.parse((await exchange(port, 'GET', '', '', '/api/notes')).body);
    assert.ok(baseline.some(n => n.body === 'Check <gate>'));
    const batch = async ids => {
      const body = JSON.stringify(ids.map(id => ({id, status:'resolved'})));
      return exchange(port, 'PATCH', `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`, body, '/api/notes');
    };
    const missed = await batch([2, 3, 99]);
    assert.equal(missed.status, 409);
    metric(missed, 'rollback');
    metric(missed, 'app');
    assert.deepEqual(JSON.parse((await exchange(port, 'GET', '', '', '/api/notes')).body), baseline);
    await db("ALTER TABLE notes ADD CONSTRAINT keep_3 CHECK(id <> 3 OR status = 'open')");
    const rejectedBatch = await batch([2, 3, 4]);
    assert.equal(rejectedBatch.status, 500);
    metric(rejectedBatch, 'rollback');
    await db('ALTER TABLE notes DROP CONSTRAINT keep_3');
    assert.deepEqual(JSON.parse((await exchange(port, 'GET', '', '', '/api/notes')).body), baseline);
    const changedBatch = await batch([3, 2]);
    assert.equal(changedBatch.status, 204);
    metric(changedBatch, 'commit');
    metric(changedBatch, 'app');
    assert.equal(await db("SELECT count(*) FROM notes WHERE status = 'resolved'"), '3');
    await db("UPDATE notes SET status='open' WHERE id IN (2,3)");
    // Exercise short, coalesced rows on both sides of a row larger than a socket read buffer.
    await db(`INSERT INTO notes(id,body,author,status) SELECT i, repeat('雪' || chr(9), CASE WHEN i=105 THEN 3300 ELSE i-99 END),
      NULL, 'open' FROM generate_series(100,111) AS i`);
    const extras = Array.from({length:12}, (_, n) => {
      const id = 111 - n;
      return {id, body:'雪\t'.repeat(id === 105 ? 3300 : id - 99), author:null, status:'open'};
    });
    const list = () => exchange(port, 'GET', '', '', '/api/notes');
    for (let i = 0; i < 2; i++) {
      const reply = await list();
      assert.equal(reply.status, 200);
      assert.deepEqual(JSON.parse(reply.body), [...extras, ...baseline]);
    }
    // Small enough on the wire, but not once tabs are escaped. No partial list or stale rows.
    await db("UPDATE notes SET body=repeat(chr(9),32768) WHERE id=105");
    assert.equal((await list()).status, 503);
    await db('DELETE FROM notes WHERE id BETWEEN 100 AND 111');
    assert.deepEqual(JSON.parse((await list()).body), baseline);
    const session = "SELECT pid FROM pg_stat_activity WHERE application_name='hum-native'";
    const original = await db(session);
    assert.match(original, /^\d+$/);
    // A changed result type invalidates the old plan. Do not replay the failed
    // request, but do not strand this session on the invalid name either.
    await db('ALTER TABLE notes ALTER COLUMN body TYPE varchar(1024)');
    const changed = await exchange(port, 'GET', '', '', '/api/notes');
    assert.equal(changed.status, 500);
    metric(changed, 'rollback');
    assert.doesNotMatch(changed.headers.get('server-timing'), /commit/);
    const refreshed = await exchange(port, 'GET', '', '', '/api/notes');
    assert.equal(refreshed.status, 200);
    metric(refreshed, 'pool'); metric(refreshed, 'sql'); metric(refreshed, 'commit');
    assert.ok(JSON.parse(refreshed.body).some(n => n.body === 'Check <gate>'));
    assert.equal(await db(session), original);
    // Hold the only lease inside COMMIT. A different worker can still serve a document,
    // but another SQL request must time out without opening an extra backend.
    await db(`CREATE FUNCTION hold_note_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(30); RETURN NEW; END; $$;
      CREATE CONSTRAINT TRIGGER hold_note_commit AFTER INSERT ON notes DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION hold_note_commit()`);
    const held = await connect(port, 10000);
    try {
      held.socket.write(request('POST', fields + close, '/notes') + note);
      const committing = `${session} AND wait_event='PgSleep' AND query='COMMIT'`;
      const until = Date.now() + 3000;
      let pid;
      while (!(pid = await db(committing)) && Date.now() < until) await delay(25);
      assert.equal(pid, original, 'expected the deferred trigger in the leased session');
      const css = await exchange(port, 'GET', '', '', '/app.css');
      assert.equal(css.status, 200);
      assert.ok(!css.headers.has('server-timing'));
      const timeout = await exchange(port, 'GET', '', '', '/api/notes');
      assert.equal(timeout.status, 503);
      assert.ok(metric(timeout, 'pool') >= 1900);
      assert.equal(metric(timeout, 'sql'), 0);
      assert.ok(!timeout.headers.has('hum-pool-handoff-us'), 'no grant on timeout');
      assert.doesNotMatch(timeout.headers.get('server-timing'), /commit|rollback/);
      // The configured statement deadline also cancels this test trigger if cleanup is delayed.
      await db(`SELECT pg_cancel_backend(${original})`);
      const rejected = await held.response('POST');
      assert.equal(rejected.status, 500);
      assert.ok(metric(rejected, 'commit') >= 1900, 'the deferred trigger blocks COMMIT, not the INSERT');
      assert.equal(await db(session), original);
    } finally {
      held.socket.destroy();
      await db('DROP TRIGGER hold_note_commit ON notes; DROP FUNCTION hold_note_commit()');
    }
    await db(`CREATE TABLE permitted(id integer PRIMARY KEY); INSERT INTO permitted SELECT id FROM notes;
      ALTER TABLE notes ADD FOREIGN KEY(id) REFERENCES permitted(id) DEFERRABLE INITIALLY DEFERRED`);
    // A deferred foreign-key conflict leaves an idle, reusable session and no new note.
    const conflict = await exchange(port, 'POST', fields, note, '/notes');
    assert.equal(conflict.status, 409);
    metric(conflict, 'commit');
    assert.equal(await db(session), original);
    assert.equal(await db('SELECT next_id FROM note_sequence'), '5');
    await db(`SELECT pg_terminate_backend(${original}, 2000)`);
    assert.equal((await exchange(port, 'POST', fields, note, '/notes')).status, 503);
    assert.equal((await exchange(port, 'GET', '', '', '/app.css')).status, 200);
    assert.equal(await db(session), '');
    // A failed replacement must return its vacant slot, not permanently exhaust a one-slot pool.
    await db('ALTER ROLE hum NOLOGIN');
    assert.equal((await exchange(port, 'GET', '', '', '/api/notes')).status, 503);
    await db('ALTER ROLE hum LOGIN');
    const reads = await Promise.all(Array.from({length: 12}, () => exchange(port, 'GET', '', '', '/api/notes')));
    assert.ok(reads.every(reply => reply.status === 200 && JSON.parse(reply.body).length === 4));
    assert.match(await db(session), /^\d+$/);
    assert.equal(await db('SELECT count(*) FROM notes'), '4');
  });
  // Leave the deliberately failing deferred foreign key in the previous fixture.
  await sql('-c', 'ALTER DATABASE hum RENAME TO deferred_checks', '-c', 'CREATE DATABASE hum OWNER hum');
  await t.test('reserved readers never lend a session to a blocked writer', async t => {
    const port = await startNative(t, 8, 'dispatch', undefined, socket, 3, undefined, 2);
    const activity = "FROM pg_stat_activity WHERE datname='hum' AND application_name LIKE 'hum-native-%'";
    assert.equal(await db(`SELECT application_name, count(*) ${activity} GROUP BY 1 ORDER BY 1`),
      'hum-native-reader|2\nhum-native-writer|1');
    const note = 'body=Uncommitted';
    const fields = `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${note.length}\r\n`;
    await db(`CREATE FUNCTION pause_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(30); RETURN NEW; END; $$;
      CREATE CONSTRAINT TRIGGER pause_commit AFTER INSERT ON notes DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION pause_commit()`);
    const held = await connect(port, 10000);
    try {
      held.socket.write(request('POST', fields + close, '/notes') + note);
      const until = Date.now() + 3000;
      let pid;
      while (!(pid = await db(`SELECT pid ${activity} AND application_name='hum-native-writer' AND wait_event='PgSleep'`)) && Date.now() < until) await delay(25);
      assert.match(pid, /^\d+$/);
      const read = await exchange(port, 'GET', '', '', '/api/notes');
      assert.equal(read.status, 200);
      assert.equal(JSON.parse(read.body).some(n => n.body === 'Uncommitted'), false);
      assert.equal((await exchange(port, 'HEAD', '', '', '/api/notes')).status, 200);
      assert.equal((await exchange(port, 'POST', fields, note, '/notes')).status, 503);
      assert.equal(await db(`SELECT count(*) ${activity}`), '3');
      await db(`SELECT pg_cancel_backend(${pid})`);
      assert.equal((await held.response('POST')).status, 500);
    } finally {
      held.socket.destroy();
      await db('DROP TRIGGER pause_commit ON notes; DROP FUNCTION pause_commit()');
    }
    assert.equal((await exchange(port, 'POST', fields, note, '/notes')).status, 303);
    assert.equal(await db("SELECT count(*) FROM notes WHERE body='Uncommitted'"), '1');
  });
  await t.test('native SQL handlers receive only the mapped key user and roles', async t => {
    const keys = await nativeKeys(t);
    const port = await startNative(t, 4, 'dispatch', undefined, socket, 1, keys.path, undefined, {ttl:60});
    const token = await issueSession(port, keys.alice);
    const page = await exchange(port, 'GET', bearer(token), '', '/');
    assert.match(page.body, /Signed in as alice/);
    assert.doesNotMatch(page.body, /Sign out|\/_hum\/session/);
    const remove = fields => exchange(port, 'DELETE', fields, '', '/api/notes/1');
    assert.equal((await remove('')).status, 401);
    assert.equal((await remove(bearer(keys.alice) + 'X-Hum-Roles: moderator\r\n')).status, 403);
    assert.match((await exchange(port, 'GET', bearer(keys.alice), '', '/')).body, /Signed in as alice/);
    assert.equal(await db('SELECT count(*) FROM notes WHERE id=1'), '1');
    assert.equal((await remove(bearer(keys.bot))).status, 204);
    assert.equal(await db('SELECT count(*) FROM notes WHERE id=1'), '0');
  });
  await sql('-c', 'ALTER DATABASE hum RENAME TO dispatch', '-c', 'CREATE DATABASE hum OWNER hum');
  await t.test('Triage rejects unkeyed startup before migration and isolates machine identities and billing', async t => {
    await assert.rejects(startNative(t, 2, 'triage', undefined, socket), /requires native bearer keys/i);
    assert.equal(await db("SELECT to_regclass('public.hum_migrations')"), '');
    const {path, alice, bot} = await nativeKeys(t);
    const port = await startNative(t, 2, 'triage', undefined, socket, 2, path, 1);
    assert.equal((await exchange(port, 'GET', '', '', '/app.css')).status, 401);
    assert.equal((await exchange(port, 'HEAD', '', '', '/app.css')).status, 401);
    assert.equal((await exchange(port, 'HEAD', bearer(alice), '', '/app.css')).status, 200);
    assert.equal((await exchange(port, 'GET', bearer(alice), '', '/app.css')).body, await readFile('examples/triage/app.css','utf8'));
    const api = async (key, suffix, status, data, method = data ? 'POST' : 'GET') => {
      const body = data ? JSON.stringify(data) : '';
      const fields = bearer(key) + (data ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` : '');
      const response = await exchange(port, method, fields, body, '/api/workspaces' + suffix);
      assert.equal(response.status, status, `${method} ${suffix}: ${response.body}`);
      if (status < 300 && response.body) return JSON.parse(response.body);
    };
    assert.equal((await api(alice, '', 200)).account, 'native:alice');
    const team = '/' + (await api(alice, '', 201, {name:'Support'})).id;
    const other = '/' + (await api(bot, '', 201, {name:'Operations'})).id;
    const create = {title:'Receipt missing', details:'Check the export.'};
    const issue = team + '/issues/' + (await api(alice, team + '/issues', 201, create)).id;
    await api(bot, issue, 404);
    await api(alice, other + '/issues', 404);
    // A hosted principal with the same label does not authorize the machine.
    await api(alice, team + '/invites', 201, {account:'robot'});
    await api(bot, team + '/accept', 404, {});
    await api(alice, team + '/invites', 201, {account:'native:robot'});
    await api(bot, team + '/accept', 204, {});
    await api(alice, issue, 200, {...create, status:'active', assignee:'native:robot', revision:1}, 'PATCH');
    assert.deepEqual((await api(bot, team + '/issues?scope=mine', 200)).issues.map(row => row.assignee), ['native:robot']);
    assert.equal((await api(bot, issue + '/comments', 201, {body:'Fixed'})).author, 'native:robot');
    const billing = team + '/billing';
    await api(bot, billing, 403);
    await api(alice, billing + '/authorize', 204, {revision:1,reference:'order',cents:2500});
    const capture = {revision:2,payment:'order',reference:'paid'};
    await api(bot, billing + '/activate', 403, capture);
    await api(alice, billing + '/activate', 204, capture);
    const paid = await api(alice, billing + '?payment=order', 200);
    assert.deepEqual([paid.plan,paid.revision,paid.issues_used,paid.activity[0].captured,paid.activity[0].actor],
      ['team',3,1,2500,'native:alice']);
  });
});
async function crashNative(port) {
  // Kill the app's container, not the attached Docker client (which would leave it running).
  const {stdout} = await docker('docker', ['ps', '--format', '{{.ID}}\t{{.Ports}}']);
  const rows = stdout.trim().split('\n').filter(row => row.split('\t')[1]?.split(', ').includes(`127.0.0.1:${port}->4317/tcp`));
  assert.equal(rows.length, 1, `expected one container publishing ${port}`);
  await docker('docker', ['kill', rows[0].split('\t')[0]]);
}

function postTask(port, title) {
  const body = JSON.stringify({title});
  return exchange(port, 'POST', `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`, body, '/api/tasks');
}

test('native storage resolves a symlinked parent before a dot-dot segment', {timeout: 25000}, async t => {
  const root = await tempStore(t);
  await mkdir(join(root, 'target', 'child'), {recursive:true});
  await mkdir(join(root, 'target', 'data'));
  await mkdir(join(root, 'data'));
  await symlink(join(root, 'target', 'child'), join(root, 'link'));
  const port = await startNative(t, 1, 'server', `${root}/link/../data`);
  assert.equal((await postTask(port, 'Physical store')).status, 201);
  assert.match(await readFile(join(root, 'target', 'data', 'snapshot.json'), 'utf8'), /Physical store/);
  await assert.rejects(readFile(join(root, 'data', 'snapshot.json')), {code:'ENOENT'});
});

test('native snapshot commits are exclusive, survive a crash and never publish failed writes', {timeout: 50000}, async t => {
  const store = await tempStore(t);
  const file = join(store, 'snapshot.json');
  const port = await startNative(t, 4, 'server', store);
  const read = p => exchange(p, 'GET', '', '', '/api/tasks').then(r => JSON.parse(r.body));
  const added = await Promise.all(['Alpha', 'Beta', 'Gamma'].map(title => postTask(port, title)));
  assert.deepEqual(added.map(r => r.status), [201, 201, 201]);
  assert.deepEqual(added.map(r => JSON.parse(r.body).id).sort((a, b) => a - b), [3, 4, 5]);
  const saved = await readFile(file, 'utf8');
  const before = await read(port);
  assert.deepEqual(JSON.parse(saved).tasks, before);
  await assert.rejects(startNative(t, 1, 'server', store), /already in use/i);
  assert.equal((await postTask(port, ' ')).status, 422);
  // Block staging after a handler has added a valid task. Even concurrent reads and
  // the next accepted write must observe the last commit, not the failed mutation.
  await mkdir(join(store, 'snapshot.tmp'));
  assert.equal((await postTask(port, 'Must not leak')).status, 500);
  assert.deepEqual(await read(port), before);
  assert.equal(await readFile(file, 'utf8'), saved);
  await rm(join(store, 'snapshot.tmp'), {recursive: true});
  // An interrupted staging write is never authoritative, even when its JSON is invalid.
  await writeFile(join(store, 'snapshot.tmp'), '{"part');
  await crashNative(port);
  const resumed = await startNative(t, 1, 'server', store);
  assert.deepEqual(await read(resumed), before);
  const home = await exchange(resumed, 'GET', '', '', '/');
  assert.doesNotMatch(home.body, /reset.*restart|saved in SQLite/i);
  const next = await postTask(resumed, 'After restart');
  assert.deepEqual([next.status, JSON.parse(next.body).id], [201, 6]);
});

test('native snapshot startup rejects corrupt, noncanonical, oversized and special files', {timeout: 65000}, async t => {
  const store = await tempStore(t);
  const file = join(store, 'snapshot.json');
  for (const contents of ['{', '{"version":1,"next_id":0,"tasks":[]}',
    '{"version":1,"next_id":1,"tasks":[]}\n', Buffer.alloc(65537, 32), Buffer.from([0xff])]) {
    await writeFile(file, contents);
    await assert.rejects(startNative(t, 2, 'server', store), /invalid state snapshot/i);
    assert.deepEqual(await readFile(file), Buffer.from(contents));
  }
  await rm(file);
  await symlink('missing', file);
  await assert.rejects(startNative(t, 2, 'server', store), /invalid state snapshot/i);
  await rm(file);
  await mkdir(file);
  await assert.rejects(startNative(t, 2, 'server', store), /invalid state snapshot/i);
  await rm(file, {recursive: true});
  await writeFile(join(store, 'snapshot.tmp'), 'unfinished');
  await writeFile(join(store, 'old.json'), 'wrong mount');
  await assert.rejects(startNative(t, 2, 'server', store), /invalid state snapshot/i);
  assert.equal(await readFile(join(store, 'snapshot.tmp'), 'utf8'), 'unfinished');
});

test('the in-memory counter refuses a configured native store', {timeout: 25000}, async t => {
  await assert.rejects(startNative(t, 1, 'native', await tempStore(t)), /does not support.*store/i);
});
