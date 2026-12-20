import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { serve } from './serve.mjs';
import { testClient } from '../host/testing.mjs';
import { createServer } from '../host/server.mjs';

const endpoint = '/_hum/metrics';
const upstream = '00-0123456789abcdef0123456789abcdef-fedcba9876543210-01';
const context = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  t.after(() => server.drain());
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('only an explicitly trusted, authenticated proxy can continue one valid traceparent', async t => {
  const log = [], secret = 'c'.repeat(64);
  const proxy = {origin: 'https://app.example.test', secret};
  const options = {command: process.execPath, proxy, log: entry => log.push(entry)};
  assert.throws(() => createServer({...options, proxy: undefined, trustTraceparent: true}), /proxy/i);
  assert.throws(() => createServer({...options, log: undefined, trustTraceparent: true}), /logging/i);
  const base = await listen(t, createServer({...options, trustTraceparent: true}));
  const guarded = await listen(t, createServer(options));
  async function get(url, parent, authenticated = true) {
    const req = request(url + '/private-target', {headers: {host: 'app.example.test', traceparent: parent,
      tracestate: 'private=vendor-value', baggage: 'token=private-value', 'X-Hum-User': 'private-owner',
      'X-Hum-Proxy': authenticated ? secret : 'invalid'}});
    const result = once(req, 'response');
    req.end();
    const [res] = await result;
    res.resume();
    await once(res, 'end');
    const id = res.headers['x-request-id'];
    const match = context.exec(res.headers.traceparent);
    assert.ok(match);
    const entry = log.find(e => e.requestId === id);
    assert.equal(entry.traceId, match[1]);
    assert.equal(entry.spanId, match[2]);
    assert.notEqual(entry.spanId, 'fedcba9876543210');
    assert.notEqual(entry.spanId, '0'.repeat(16));
    assert.equal(res.headers.tracestate, undefined);
    assert.equal(res.headers.baggage, undefined);
    return entry;
  }
  const continued = await get(base, upstream.slice(0, -2) + '00'); // The caller cannot suppress local recording.
  assert.equal(continued.status, 404);
  assert.equal(continued.traceId, '0123456789abcdef0123456789abcdef');
  assert.equal(continued.parentSpanId, 'fedcba9876543210');
  assert.notEqual(continued.requestId, continued.traceId);
  assert.notEqual((await get(base, upstream)).spanId, continued.spanId);
  const roots = [await get(guarded, upstream), await get(base, upstream, false)];
  assert.equal(roots[1].status, 403);
  for (const invalid of [upstream.replace('00-', 'ff-'), upstream.toUpperCase(), [upstream, upstream],
    upstream.replace(continued.traceId, '0'.repeat(32)), upstream.replace(continued.parentSpanId, '0'.repeat(16)),
    upstream + '-extra', 'private-invalid']) roots.push(await get(base, invalid));
  for (const entry of roots) {
    assert.equal(entry.traceId, entry.requestId);
    assert.notEqual(entry.traceId, continued.traceId);
    assert.equal(entry.parentSpanId, undefined);
  }
  assert.doesNotMatch(JSON.stringify(log), /private-|vendor-value/);
});

test('a preflight continues the trace only after authenticating the proxy', async t => {
  const log = [], secret = 'b'.repeat(64), origin = 'https://console.example';
  const client = await testClient(t, {proxy:{origin:'https://api.example', secret}, corsOrigins:[origin],
    trustTraceparent:true, log:entry => log.push(entry)});
  for (const valid of [false, true]) {
    const req = request(client.origin + '/api/tasks', {method:'OPTIONS', headers:{host:'api.example', origin,
      'Access-Control-Request-Method':'PATCH', 'X-Hum-User':'operator', 'X-Hum-Proxy':valid ? secret : 'invalid', traceparent:upstream}});
    const result = once(req, 'response');
    req.end();
    const [res] = await result;
    res.resume();
    await once(res, 'end');
    assert.equal(res.statusCode, valid ? 204 : 403);
    const id = res.headers['x-request-id'];
    const entry = log.find(e => e.requestId === id);
    assert.equal(entry.traceId, valid ? upstream.split('-')[1] : id);
    assert.equal(entry.parentSpanId, valid ? upstream.split('-')[2] : undefined);
    assert.equal(res.headers.traceparent, `00-${entry.traceId}-${entry.spanId}-01`);
  }
});

test('an unavailable worker returns a correlated server error, but a quiet host issues only the request ID', async t => {
  const entries = [];
  const options = {command: process.execPath, args: ['--version']}; // Exits without a worker frame.
  const loud = await listen(t, createServer({...options, log: entry => entries.push(entry)}));
  const failure = await fetch(loud + '/?customer=private-customer');
  assert.equal(failure.status, 502);
  await failure.text();
  const id = failure.headers.get('x-request-id');
  const event = entries.find(e => e.requestId === id);
  assert.equal(event.outcome, 'server_error');
  assert.equal(failure.headers.get('traceparent'), `00-${id}-${event.spanId}-01`);
  assert.doesNotMatch(JSON.stringify(entries), /private-customer/);
  const quiet = await listen(t, createServer(options));
  const miss = await fetch(quiet + '/missing', {headers: {traceparent: upstream}});
  assert.equal(miss.status, 404);
  assert.match(miss.headers.get('x-request-id'), /^[0-9a-f]{32}$/);
  assert.equal(miss.headers.has('traceparent'), false);
  await miss.text();
});

test('request IDs follow the worker, not a caller-provided ID, path parameter or query', async t => {
  const log = [];
  const base = await serve(t, 'gateway', entry => log.push(entry));
  const ids = await Promise.all(['secret-one', 'secret-two'].map(async value => {
    const response = await fetch(`${base}/trace/${value}?q=confidential`, {headers: {'X-Request-ID': '0'.repeat(32)}});
    assert.equal(response.status, 200);
    const id = response.headers.get('x-request-id');
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.notEqual(id, '0'.repeat(32));
    assert.equal(await response.text(), id);
    assert.match(response.headers.get('server-timing'), /queue;dur=[\d.]+, worker;dur=[\d.]+/);
    return id;
  }));
  assert.notEqual(ids[0], ids[1]);
  for (const id of ids) {
    const event = log.find(entry => entry.event === 'request' && entry.requestId === id);
    assert.equal(event.route, '/trace/:value');
    assert.equal(event.status, 200);
    assert.ok(event.queueMs >= 0 && event.workerMs >= 0);
  }
  assert.doesNotMatch(JSON.stringify(log), /secret-one|secret-two|confidential/);
  assert.equal((await fetch(base + endpoint)).status, 404);
});

test('SQL timings distinguish rejected input, commits and rollbacks without recording values', async t => {
  const events = [];
  const client = await testClient(t, {pkg: 'examples/ledger', log: event => events.push(event)});
  const memo = 'private ledger entry';
  for (const [cents, status, calls] of [['1', 422, 0], [8000, 201, 3], [3000, 409, 2]]) {
    const response = await client.json('POST', '/entries', {memo, cents});
    assert.equal(response.status, status);
    await response.text();
    const entry = events.find(e => e.requestId === response.headers.get('x-request-id'));
    assert.equal(entry.statements, calls);
    assert.equal(entry.outcome, status === 201 ? 'success' : 'client_error');
    assert.equal(entry.finishOperation, calls === 0 ? undefined : status === 201 ? 'commit' : 'rollback');
    if (calls === 0) {
      assert.equal(entry.sqlMs, undefined);
      assert.equal(entry.finishMs, undefined);
    } else {
      assert.ok(entry.sqlMs >= 0 && entry.finishMs >= 0);
      assert.ok(entry.sqlMs + entry.finishMs <= entry.workerMs + 0.002);
    }
  }
  const list = await client.request('/entries');
  assert.deepEqual(await list.json(), [{id: 1, memo, cents: 8000}]);
  assert.doesNotMatch(JSON.stringify(events), /private ledger entry|SELECT|INSERT|UPDATE|"cents"/);
});

test('metrics require the same credentials as application requests and expose bounded labels only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-observe-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'observer', keys], {encoding: 'utf8'}).trim();
  const base = await serve(t, 'server', undefined, {metrics: true, keys});
  const headers = {Authorization: `Bearer ${key}`};
  assert.equal((await fetch(base + endpoint)).status, 401);
  const read = await fetch(base + '/api/tasks/2', {headers});
  assert.equal((await read.json()).id, 2);
  assert.equal((await fetch(base + '/secret-item?customer=secret-value', {headers})).status, 404);
  const snapshot = await fetch(base + endpoint, {headers});
  assert.match(snapshot.headers.get('content-type'), /text\/plain; version=0.0.4/);
  const metrics = await snapshot.text();
  assert.match(metrics, /^hum_http_requests_total\{method="GET",status="200"\} 1$/m);
  assert.match(metrics, /^hum_http_requests_total\{method="GET",status="404"\} 1$/m);
  assert.match(metrics, /^hum_http_request_duration_seconds_bucket\{le="\+Inf"\} 2$/m);
  assert.match(metrics, /^hum_http_request_duration_seconds_count 2$/m);
  assert.match(metrics, /^hum_http_requests_in_flight 0$/m);
  assert.doesNotMatch(metrics, /observer|secret-|\/api\/tasks|customer/);
  assert.ok(!metrics.includes(key));
  assert.equal(await (await fetch(base + endpoint, {method: 'HEAD', headers})).text(), '');
  assert.equal((await fetch(base + endpoint, {method: 'POST', headers})).status, 405);
});

test('metrics alone observe completed SQL stages and distinguish capacity from open connections', async t => {
  const client = await testClient(t, {pkg: 'examples/ledger', metrics: true});
  const pending = request(client.origin + '/entries', {method: 'POST', headers: {
    Expect: '100-continue', 'Content-Length': 2, 'Content-Type': 'application/json'}});
  t.after(() => pending.destroy());
  const accepted = once(pending, 'continue');
  pending.flushHeaders();
  await accepted;
  const inFlight = await (await client.request(endpoint)).text();
  assert.match(inFlight, /^hum_http_admitted 1$/m);
  assert.match(inFlight, /^hum_http_admission_limit 32$/m);
  const completed = once(pending, 'response');
  pending.end('{}');
  const [invalid] = await completed;
  assert.equal(invalid.statusCode, 422);
  invalid.resume();
  await once(invalid, 'end');
  for (const [cents, status] of [[8000, 201], [3000, 409]]) {
    const result = await client.json('POST', '/entries', {memo: 'private', cents});
    assert.equal(result.status, status);
    await result.text();
  }
  const metrics = await (await client.request(endpoint)).text();
  for (const [stage, count] of [['queue', 3], ['worker', 3], ['sql', 2], ['commit', 1], ['rollback', 1]]) {
    assert.match(metrics, new RegExp(`^hum_http_stage_duration_seconds_count\\{stage="${stage}"\\} ${count}$`, 'm'));
    assert.match(metrics, new RegExp(`^hum_http_stage_duration_seconds_bucket\\{stage="${stage}",le="\\+Inf"\\} ${count}$`, 'm'));
    const sum = metrics.match(new RegExp(`^hum_http_stage_duration_seconds_sum\\{stage="${stage}"\\} (\\S+)$`, 'm'));
    assert.ok(sum && Number(sum[1]) > 0);
  }
  assert.match(metrics, /^hum_http_admitted 0$/m);
  assert.match(metrics, /^hum_http_outcomes_total\{outcome="client_error"\} 2$/m);
  assert.doesNotMatch(metrics, /entries|private|INSERT|UPDATE/);
});

test('extension methods share one series without leaking targets or IDs', async t => {
  const client = await testClient(t, {metrics: true});
  for (const method of ['COPY', 'PROPFIND', 'MOVE']) {
    const reply = await client.request('/secret-target?key=secret-value', {method, headers: {traceparent: upstream}});
    assert.ok(reply.status >= 400);
    await reply.text();
  }
  const metrics = await (await client.request(endpoint)).text();
  const rows = metrics.split('\n').filter(s => s.startsWith('hum_http_requests_total{'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^hum_http_requests_total\{method="OTHER",status="4\d\d"\} 3$/);
  assert.doesNotMatch(metrics, /secret-|0123456789abcdef|COPY|PROPFIND|MOVE/);
});

test('upgrade closes one HTTP span at acceptance; drain closes an open event stream', async t => {
  const log = [];
  const server = createServer({command: resolve('hum'), args: ['worker', 'examples/gateway'], metrics: true, log: e => log.push(e)});
  const origin = await listen(t, server);
  await server.probe();
  const req = request(origin + '/socket', {headers: {Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'MDEyMzQ1Njc4OUFCQ0RFRg=='}});
  const handshake = once(req, 'upgrade', {signal: AbortSignal.timeout(5000)});
  req.end();
  const [res, socket] = await handshake;
  t.after(() => socket.destroy());
  assert.match(res.headers.traceparent, context);
  const upgraded = log.filter(e => e.requestId === res.headers['x-request-id']);
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0].status, 101);
  assert.equal(upgraded[0].outcome, 'success');
  const stream = await fetch(origin + '/events');
  assert.equal(stream.status, 200);
  const metrics = await (await fetch(origin + endpoint)).text();
  assert.match(metrics, /^hum_http_requests_in_flight 1$/m);
  assert.match(metrics, /^hum_http_admitted 0$/m);
  await server.drain();
  const ended = log.filter(e => e.requestId === stream.headers.get('x-request-id'));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].outcome, 'disconnected');
  assert.equal(ended[0].status, 499);
  assert.equal(log.filter(e => e.status === 101).length, 1);
});
