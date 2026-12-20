import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const request = (method, fields = '') => `${method} /api/count HTTP/1.1\r\nHost: localhost\r\n${fields}\r\n`;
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

async function exchange(port, method, fields = '', payload = '') {
  const client = await connect(port);
  try {
    client.socket.write(request(method, fields + close) + payload);
    const reply = await client.response(method);
    assert.equal(reply.headers.get('connection')?.toLowerCase(), 'close');
    await client.eof();
    return reply;
  } finally { client.socket.destroy(); }
}

async function startNative(t, workers) {
  const reservation = createServer();
  reservation.listen(0, host);
  await once(reservation, 'listening');
  const {port} = reservation.address();
  await new Promise((resolve, reject) => reservation.close(e => e ? reject(e) : resolve()));
  // Host service settings must not change this native-only fixture. Preserve Docker's environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  if (workers !== undefined) env.HUM_NATIVE_WORKERS = String(workers);
  const child = spawn('./hum', ['native', 'examples/native', String(port)], {env, stdio: ['ignore', 'ignore', 'pipe']});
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
      const {status, body} = await exchange(port, 'GET');
      assert.equal(status, 200);
      assert.equal(body, '0');
      return port;
    } catch (e) {
      // Docker may publish the port just before the app has bound its listener.
      if (!['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(e.code) && e.message !== 'EOF in response headers') throw e;
      await delay(50);
    }
  }
  throw new Error(`Native listener did not start: ${log}`);
}

test('native counter over loopback TCP', {timeout: 75000}, async t => {
  const port = await startNative(t);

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
