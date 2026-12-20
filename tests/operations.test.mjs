import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from './serve.mjs';
import { testClient } from '../host/testing.mjs';

const endpoint = '/_hum/metrics';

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
