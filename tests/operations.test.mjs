import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer as httpServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { serve } from './serve.mjs';
import { testClient } from '../host/testing.mjs';
import { createServer } from '../host/server.mjs';
import { startEngine } from '../host/engine.mjs';
import { Worker } from '../host/worker.mjs';
import { createRedis } from '../host/redis.mjs';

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

async function collector(t, handle) {
  const server = httpServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}/v1/traces`;
}

test('OTLP exports completed child and root spans without logging or request data', async t => {
  const batches = [];
  const url = await collector(t, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/traces');
    assert.equal(req.headers['content-type'], 'application/json');
    let text = '';
    for await (const chunk of req) text += chunk;
    batches.push(JSON.parse(text));
    res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
  });
  const secret = 'c'.repeat(64), proxy = {origin:'https://app.example.test', secret};
  const server = createServer({command:process.execPath, proxy, otlpTracesUrl:url, trustTraceparent:true});
  const base = await listen(t, server);
  const headers = {host:'app.example.test', origin:proxy.origin, traceparent:upstream, 'X-Hum-User':'private-owner', baggage:'private-data'};
  const responses = [];
  for (const credential of [secret, 'denied']) {
    const req = request(base + '/private-item?q=private-query', {method:'POST', headers:{...headers, 'X-Hum-Proxy':credential}});
    const result = once(req, 'response');
    req.end('private-body');
    const [res] = await result;
    res.resume(); await once(res, 'end'); responses.push(res);
  }
  await fetch(base + '/healthz');
  await server.drain();
  const spans = batches.flatMap(b => b.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans)));
  assert.equal(spans.length, 2);
  for (const [i, res] of responses.entries()) {
    const match = context.exec(res.headers.traceparent);
    assert.ok(match);
    const span = spans.find(s => s.spanId === match[2]);
    assert.equal(span.kind, 2);
    assert.equal(span.traceId, i ? res.headers['x-request-id'] : upstream.split('-')[1]);
    assert.equal(span.parentSpanId, i ? undefined : upstream.split('-')[2]);
    assert.equal(Number(span.attributes.find(a => a.key === 'http.response.status_code').value.intValue), i ? 403 : 404);
    assert.ok(BigInt(span.startTimeUnixNano) > 0n && BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
  }
  assert.doesNotMatch(JSON.stringify(batches), /private-|cccccccccccccccc|denied/);
  assert.ok(batches.every(b => b.resourceSpans.every(r => !r.resource.attributes.some(a => a.key === 'service.instance.id'))));
});

test('OTLP rejects remote plaintext and credentials without echoing the URL', () => {
  for (const url of ['http://example.com/v1/traces', 'http://localhost.example.com/v1/traces',
    'https://private-user:private-password@example.com/v1/traces', 'https://example.com/?key=private-secret',
    'file:///private-secret', 'https://example.com/#private-secret', '']) {
    assert.throws(() => createServer({command:'hum', otlpTracesUrl:url}), e => /OTLP/.test(e.message) && !/private-/.test(e.message));
  }
});

test('OTLP HTTPS verifies the collector CA and hostname', {skip:process.env.HUM_TEST_OTLP_TLS !== '1'}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-collector-ca-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const run = promisify(execFile), key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  await run('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout',key,'-out',cert]);
  let received = 0;
  const receiver = httpsServer({key:readFileSync(key), cert:readFileSync(cert)}, (req, res) => {
    received++; req.resume(); res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
  });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const port = receiver.address().port;
  const source = `import {createServer} from ${JSON.stringify(new URL('../host/server.mjs', import.meta.url).href)};
    const host = createServer({command:process.execPath, otlpTracesUrl:process.argv[1]});
    await new Promise(resolve => host.listen(0,'127.0.0.1',resolve));
    await (await fetch('http://127.0.0.1:'+host.address().port+'/miss')).text(); await host.drain();`;
  for (const [name, trusted, accepted] of [['localhost',false,0], ['127.0.0.1',true,0], ['localhost',true,1]]) {
    const env = {...process.env}; delete env.NODE_EXTRA_CA_CERTS;
    if (trusted) env.NODE_EXTRA_CA_CERTS = cert;
    await run(process.execPath, ['--dns-result-order=ipv4first','--input-type=module','-e',source, `https://${name}:${port}/v1/traces`], {env});
    assert.equal(received, accepted);
  }
});

const sqlRouter = `
  const fs = require('node:fs');
  const [journal, gate] = process.argv.slice(1);
  if (gate && fs.existsSync(gate)) process.exit();
  console.log('http\\t3\\t' + JSON.stringify([{id:'notes', sql:'CREATE TABLE notes(value INTEGER NOT NULL)'}]));
  let awaitingSql = false, held = false, rejected = false;
  const reply = (body, status = 200) => console.log(JSON.stringify({status, kind:'text', body, title:'', allow:'', location:''}));
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    if (awaitingSql) {
      awaitingSql = false;
      if (!held) return reply(line, rejected ? 409 : 200);
      fs.writeFileSync(journal, 'uncommitted');
      const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); reply(line); } }, 10);
      return;
    }
    const [method, path] = line.split('\\t');
    held = path === '/held';
    rejected = path === '/rejected';
    if (held || rejected || path === '/stored') {
      awaitingSql = true;
      console.log('SQL\\t' + JSON.stringify(method === 'PUT' ? ['execute','INSERT INTO notes VALUES (?)',[71]] : ['query','SELECT value FROM notes',[]]));
      return;
    }
    if (method === 'POST') {
      fs.appendFileSync(journal, 'attempt\\n');
      fs.writeFileSync(gate, 'down');
      process.exit(1);
    }
    reply('ok');
  });`;

const attribute = (attrs, key) => attrs.find(a => a.key === key)?.value;

async function collectResources(t, resources) {
  return collector(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    resources.push(...JSON.parse(text).resourceSpans);
    res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
  });
}

test('invalid replica IDs fail at startup without echoing the value, even with no sinks', () => {
  for (const instanceId of ['', 'x'.repeat(65), '.private', 'private/token', 'private@example', 'private\n',
    ' private', 'réplica', null, 3, ['private']]) {
    assert.throws(() => createServer({command:process.execPath, instanceId}), e =>
      /HUM_INSTANCE_ID/.test(e.message) && !/private|réplica|x{65}/.test(e.message));
  }
});

test('replicas identify the same request in logs and OTLP resources without multiplying metric series', async t => {
  const resources = [], entries = [], otlpTracesUrl = await collectResources(t, resources);
  const requestIds = new Map(), hosts = [];
  for (const instanceId of ['Edge_1.A-' + 'x'.repeat(55), 'b', undefined]) {
    const server = createServer({command:process.execPath, args:['-e',sqlRouter], database:':memory:',
      metrics:true, otlpTracesUrl, instanceId, log:entry => entries.push(entry)});
    const base = await listen(t, server);
    await server.probe();
    hosts.push({server, base, instanceId});
  }
  for (const {server, base, instanceId} of hosts) {
    const response = await fetch(base + '/private-target?q=private-value', {headers:{'X-Hum-Instance-Id':'private-header'}});
    assert.equal(await response.text(), 'ok');
    assert.equal(response.headers.has('x-hum-instance-id'), false);
    requestIds.set(instanceId, response.headers.get('x-request-id'));
    const metrics = await (await fetch(base + endpoint)).text();
    assert.deepEqual(metrics.match(/^hum_instance_info[^\n]*/gm) ?? [], instanceId ? [`hum_instance_info{instance_id="${instanceId}"} 1`] : []);
    assert.doesNotMatch(metrics.replace(/^hum_instance_info[^\n]*/gm, ''), /instance_id|private-/);
    await server.drain();
    const drained = entries.at(-1);
    assert.equal(drained.event, 'draining');
    assert.equal(drained.instanceId, instanceId);
  }
  for (const [id, requestId] of requestIds) {
    const entry = entries.find(e => e.requestId === requestId);
    assert.equal(entry.instanceId, id);
    const matches = resources.flatMap(r => r.scopeSpans.flatMap(scope => scope.spans
      .filter(s => attribute(s.attributes, 'hum.request_id')?.stringValue === requestId).map(span => ({r, span}))));
    assert.equal(matches.length, 1);
    const {r, span} = matches[0];
    assert.equal(attribute(r.resource.attributes, 'service.instance.id')?.stringValue, id);
    assert.equal(attribute(r.resource.attributes, 'service.name').stringValue, 'hum');
    assert.equal(span.spanId, entry.spanId);
    assert.equal(attribute(span.attributes, 'hum.queue_ms').doubleValue, entry.queueMs);
    assert.equal(attribute(span.attributes, 'hum.worker_ms').doubleValue, entry.workerMs);
    assert.equal(attribute(span.attributes, 'hum.sql_ms'), undefined);
    assert.equal(attribute(span.attributes, 'service.instance.id'), undefined);
  }
  assert.doesNotMatch(JSON.stringify([resources, entries]), /private-/);
});

test('the host environment tags startup, document sessions and shutdown with one replica ID',
  {skip:process.platform === 'win32', timeout:5000}, async t => {
    const document = `console.log('ok\\t0\\tHello'); require('node:readline').createInterface({input:process.stdin})
      .on('line', () => console.log('stale\\t0\\tHello'));`;
    const child = spawn(process.execPath, [resolve('host/server.mjs'), '--port','0','--',process.execPath,'-e',document],
      {env:{HUM_LOG:'1', HUM_INSTANCE_ID:'doc-01'}, stdio:['ignore','pipe','inherit']});
    const closed = once(child, 'close');
    t.after(async () => { child.kill('SIGKILL'); await closed; });
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const ready = JSON.parse((await lines.next()).value);
    assert.equal(ready.event, 'ready');
    assert.equal(ready.instanceId, 'doc-01');
    const response = await fetch(`http://127.0.0.1:${ready.port}/`);
    assert.equal(response.status, 200); await response.text();
    child.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null]);
    const events = [];
    for await (const line of lines) {
      const entry = JSON.parse(line);
      assert.equal(entry.instanceId, 'doc-01');
      events.push(entry.event);
    }
    assert.deepEqual(events.sort(), ['draining','request','session_closed']);
  });

test('OTLP alone reports the attempted SQL phase and preserves error and drain outcomes', async t => {
  const resources = [], otlpTracesUrl = await collectResources(t, resources);
  const server = createServer({command:process.execPath, args:['-e',sqlRouter], database:':memory:', otlpTracesUrl});
  const base = await listen(t, server);
  await server.probe();
  const requests = [];
  for (const [path, status] of [['/stored', 200], ['/rejected', 409], ['/app.css', 404]]) {
    const response = await fetch(base + path, {method:'PUT'});
    assert.equal(response.status, status);
    await response.text();
    requests.push(response.headers.get('x-request-id'));
  }
  await server.drain();
  const spans = resources.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
  assert.equal(spans.length, requests.length);
  for (const [i, id] of requests.entries()) {
    const attrs = spans.find(s => attribute(s.attributes, 'hum.request_id').stringValue === id).attributes;
    assert.equal(attribute(attrs, 'hum.outcome').stringValue, i ? 'client_error' : 'success');
    const expected = i === 2 ? [] : ['queue', 'worker', 'sql', i ? 'rollback' : 'commit'];
    for (const phase of ['queue','worker','sql','commit','rollback','queue_abandoned']) {
      const value = attribute(attrs, `hum.${phase}_ms`);
      if (expected.includes(phase)) assert.ok(Number.isFinite(value?.doubleValue) && value.doubleValue >= 0, phase);
      else assert.equal(value, undefined);
    }
  }
  assert.doesNotMatch(JSON.stringify(resources), /INSERT|SELECT|\/app.css|\/stored|\/rejected/);
});

async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout;
  do { if (await fn()) return; await delay(20); } while (Date.now() < end);
  assert.fail('Timed out waiting for the dependency transition');
}

test('a queued disconnect reports observed wait without claiming worker time or dispatch', {timeout:6000}, async t => {
  const resources = [], entries = [], otlpTracesUrl = await collectResources(t, resources);
  const dir = mkdtempSync(join(tmpdir(), 'hum-queue-wait-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const journal = join(dir, 'busy'), gate = join(dir, 'release');
  const server = createServer({command:process.execPath, args:['-e',sqlRouter,journal,gate], database:':memory:',
    otlpTracesUrl, metrics:true, log:entry => entries.push(entry)});
  const base = await listen(t, server);
  await server.probe();
  const held = fetch(base + '/held', {method:'PUT'}).then(res => res.text());
  try {
    await until(() => existsSync(journal));
    const req = request(base + '/private-target');
    const aborted = once(req, 'error');
    req.end();
    await until(async () => /^hum_http_queued 1$/m.test(await (await fetch(base + endpoint)).text()));
    req.destroy(); await aborted;
    await until(() => entries.some(e => e.outcome === 'disconnected'));
    const metrics = await (await fetch(base + endpoint)).text();
    assert.match(metrics, /^hum_http_stage_duration_seconds_count\{stage="queue_abandoned"\} 1$/m);
    assert.match(metrics, /^hum_http_stage_duration_seconds_count\{stage="queue"\} 0$/m);
  } finally { writeFileSync(gate, 'release'); await held; }
  await server.drain();
  const entry = entries.find(e => e.outcome === 'disconnected');
  assert.ok(entry.queueAbandonedMs > 0 && entry.queueAbandonedMs <= entry.ms);
  assert.equal(entry.queueMs, undefined);
  assert.equal(entry.workerMs, undefined);
  const span = resources.flatMap(r => r.scopeSpans.flatMap(s => s.spans)).find(s => s.spanId === entry.spanId);
  assert.equal(span.status.code, 2);
  assert.equal(attribute(span.attributes, 'hum.queue_abandoned_ms').doubleValue, entry.queueAbandonedMs);
  assert.equal(attribute(span.attributes, 'hum.worker_ms'), undefined);
});

test('OTLP rejects protocol switches and invalid acknowledgements, then exports the next batch', {timeout:5000}, async t => {
  const replies = [
    [101, {Connection:'Upgrade', Upgrade:'example'}, ''],
    [200, {}, '{}'], [200, {'Content-Type':'text/plain'}, '{}'],
    ...['', 'not json', 'null', '[]', '{"partialSuccess":false}', '{"partialSuccess":{"rejectedSpans":[0]}}']
      .map(body => [200, {'Content-Type':'application/json'}, body]),
    [200, {'Content-Type':'Application/JSON; charset=utf-8'}, '{}'],
  ];
  let submitted = 0;
  const url = await collector(t, (req, res) => {
    req.resume();
    const [status, headers, body] = replies[submitted++];
    res.writeHead(status, headers).end(body);
  });
  const server = createServer({command:process.execPath, args:['-e',sqlRouter], database:':memory:',
    metrics:true, otlpTracesUrl:url, shutdownTimeoutMs:100});
  const base = await listen(t, server);
  await server.probe();
  for (let i = 1; i <= replies.length; i++) {
    assert.equal((await fetch(base + '/app.css', {method:'HEAD'})).status, 404);
    const failed = Math.min(i, replies.length - 1);
    await until(async () => {
      // Keep scrapes independent of fetch's connection pool for the HEAD requests.
      const scrape = request(base + endpoint, {agent:false});
      const response = once(scrape, 'response');
      scrape.end();
      const [res] = await response;
      let metrics = '';
      for await (const chunk of res) metrics += chunk;
      return metrics.includes(`hum_otlp_export_failures_total ${failed}\n`) &&
        metrics.includes(`hum_otlp_spans_dropped_total ${failed}\n`) &&
        metrics.includes(`hum_otlp_spans_exported_total ${i - failed}\n`);
    }, 1500);
  }
  assert.equal(submitted, replies.length);
});

test('OTLP failure and overload do not affect readiness; drain abandons a stalled export', {timeout:5000}, async t => {
  let mode = 'reject', submitted = 0;
  const url = await collector(t, (req, res) => {
    req.resume();
    submitted++;
    if (mode === 'reject') res.writeHead(307, {Location:'/do-not-follow'}).end();
    if (mode === 'accept') res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
    if (mode === 'partial') res.writeHead(200, {'Content-Type':'application/json'}).end('{"partialSuccess":{"rejectedSpans":"1"}}');
  });
  const server = createServer({command:process.execPath, args:['-e', sqlRouter], database:':memory:',
    metrics:true, otlpTracesUrl:url, shutdownTimeoutMs:100});
  const base = await listen(t, server);
  await server.probe();
  const metrics = async () => (await fetch(base + endpoint)).text();
  assert.equal(await (await fetch(base + '/')).text(), 'ok');
  await until(async () => /^hum_otlp_export_failures_total 1$/m.test(await metrics()));
  assert.equal(submitted, 1);
  mode = 'accept';
  assert.equal(await (await fetch(base + '/')).text(), 'ok');
  await until(async () => /^hum_otlp_spans_exported_total 1$/m.test(await metrics()));
  mode = 'partial';
  assert.equal(await (await fetch(base + '/')).text(), 'ok');
  await until(async () => /^hum_otlp_spans_dropped_total 2$/m.test(await metrics()));
  mode = 'stall';
  // One pipelined burst of short host responses: fill the bounded queue without
  // timing 160 subprocess round trips against the collector's own deadline.
  const {host, port} = new URL(base), socket = connect(Number(port), '127.0.0.1');
  t.after(() => socket.destroy());
  let replies = '';
  socket.setEncoding('latin1').on('data', chunk => { replies += chunk; });
  const ended = once(socket, 'end');
  const head = `HEAD /app.css HTTP/1.1\r\nHost: ${host}\r\n`;
  socket.write(`${head}\r\n`.repeat(159) + head + 'Connection: close\r\n\r\n');
  await ended;
  assert.equal(replies.match(/HTTP\/1\.1 404/g)?.length, 160);
  assert.equal(await (await fetch(base + '/')).text(), 'ok');
  assert.equal((await fetch(base + '/readyz')).status, 200);
  const snapshot = await metrics();
  assert.ok(Number(snapshot.match(/^hum_otlp_spans_dropped_total (\d+)$/m)[1]) > 2);
  assert.ok(Number(snapshot.match(/^hum_otlp_spans_pending (\d+)$/m)[1]) <= 128);
  await until(() => submitted >= 4);
  await server.drain();
});

test('readiness withdraws a live worker whose idle SQLite connection stops answering', {skip:process.platform === 'win32'}, async t => {
  const worker = new Worker({command:process.execPath, args:['-e', sqlRouter], frameTimeoutMs:500});
  let sql, health;
  t.after(async () => {
    sql?.signal('SIGCONT'); worker.stop(); sql?.stop(); await Promise.all([worker.closed, sql?.closed]);
  });
  await worker.probe();
  await startEngine(worker, JSON.parse, {database:':memory:', startWorker:options => sql = new Worker(options),
    observeDependencies:value => { health = value; }});
  sql.signal('SIGSTOP');
  assert.equal(health.snapshot().worker, true);
  assert.equal(await health.ready(), false);
  assert.equal(health.snapshot().sql, false);
});

for (const enabled of [false, true]) {
  test(`readiness leaves a busy SQL transaction intact with Redis ${enabled ? 'enabled' : 'disabled'}`,
    {skip:enabled && !process.env.HUM_TEST_REDIS, timeout:8000}, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hum-healthy-transaction-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const journal = join(dir, 'uncommitted'), gate = join(dir, 'release');
    const shared = enabled ? createRedis(process.env.HUM_TEST_REDIS, basename(dir)) : null; // PING only; no keys.
    t.after(() => shared?.close());
    await shared?.connect();
    let health, opened = 0;
    const sockets = channel('net.client.socket'), observe = () => { opened++; };
    sockets.subscribe(observe); t.after(() => sockets.unsubscribe(observe));
    const children = [], spawn = options => { const w = new Worker(options); children.push(w); return w; };
    t.after(async () => { for (const w of children) w.stop(); await Promise.all(children.map(w => w.closed)); });
    const worker = spawn({command:process.execPath, args:['-e', sqlRouter, journal, gate], frameTimeoutMs:3000});
    await worker.probe();
    const engine = await startEngine(worker, JSON.parse, {database:':memory:', startWorker:spawn, shared,
      observeDependencies:value => { health = value; }});
    const send = (method, path) => engine.exchange(method, `${method}\t${path}\t\t\t\n`, null, null, () => true, () => {});
    const pending = send('PUT', '/held');
    try {
      await until(() => existsSync(journal));
      assert.equal(await health.ready(), true);
      assert.equal(health.snapshot().redis, enabled ? true : undefined);
      assert.equal(opened, 0, 'readiness must not open a network connection');
    } finally { writeFileSync(gate, 'release'); }
    assert.equal((await pending).body, '1');
    assert.deepEqual(JSON.parse((await send('GET', '/stored')).body), [{value:71}]);
  });
}

test('SIGTERM withdraws readiness while routed traffic can still commit during a rolling stop', {skip:process.platform === 'win32', timeout:8000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-rolling-stop-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const journal = join(dir, 'in-flight'), gate = join(dir, 'release'), database = join(dir, 'app.sqlite');
  const child = spawn(process.execPath, [resolve('host/server.mjs'), '--port', '0', '--', process.execPath, '-e', sqlRouter, journal, gate], {
    env:{HUM_DATABASE:database, HUM_PRE_DRAIN_MS:'1000'}, stdio:['ignore','pipe','inherit']});
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  const [line] = await once(child.stdout, 'data', {signal:AbortSignal.timeout(3000)});
  const base = line.toString().trim();
  assert.equal((await fetch(base + '/readyz')).status, 200);
  child.kill('SIGTERM');
  await until(async () => (await fetch(base + '/readyz')).status === 503);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  const write = fetch(base + '/held', {method:'PUT'}).then(res => res.text());
  try {
    await until(() => existsSync(journal)); // The old host accepted this write AFTER becoming unready.
    child.kill('SIGTERM');
    const {hostname, port} = new URL(base);
    await until(() => new Promise((resolve, reject) => {
      const socket = connect(Number(port), hostname);
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', err => err.code === 'ECONNREFUSED' ? resolve(true) : reject(err));
    }));
    assert.equal(child.exitCode, null); // The listener is closed but the transaction is still running.
  } finally { writeFileSync(gate, 'release'); }
  assert.equal(await write, '1');
  assert.deepEqual(await exited, [0, null]);
  rmSync(gate);
  const replacement = createServer({command:process.execPath, args:['-e', sqlRouter, journal, gate], database});
  const next = await listen(t, replacement);
  await replacement.probe();
  assert.deepEqual(await (await fetch(next + '/stored')).json(), [{value:71}]);
});

test('drain answers a pending readiness probe without waiting for its SQL connection', {skip:process.platform === 'win32', timeout:5000}, async t => {
  const server = createServer({command:process.execPath, args:['-e', sqlRouter], database:':memory:', preDrainMs:700, frameTimeoutMs:2000});
  const base = await listen(t, server);
  const children = [], spawned = channel('child_process'), capture = ({process}) => children.push(process);
  spawned.subscribe(capture);
  try { await server.probe(); } finally { spawned.unsubscribe(capture); }
  const sql = children.find(child => child.spawnargs.includes(resolve('host/sql-worker.mjs')));
  assert.ok(sql && sql.kill('SIGSTOP'));
  try {
    const started = once(server, 'request');
    const pending = fetch(base + '/readyz', {headers:{Connection:'close'}});
    await started;
    server.drain();
    assert.equal((await pending).status, 503);
    assert.equal(server.listening, true, 'the monitor must see withdrawal before the listener closes');
    assert.equal((await fetch(base + '/healthz')).status, 200);
  } finally { sql.kill('SIGCONT'); }
  await server.drain();
});

test('drain during preflight skips grace, cancels the worker and shares the first probe outcome', async t => {
  const server = createServer({command:process.execPath, args:['-e','process.stdin.resume()'], preDrainMs:60_000});
  await listen(t, server);
  const probe = server.probe(), rejected = assert.rejects(probe);
  const stopping = server.drain();
  assert.equal(server.drain(), stopping);
  assert.equal(server.probe(), probe);
  assert.equal(server.listening, false);
  await Promise.all([stopping, rejected]);
});

test('a late startup probe cannot interrupt traffic on a serving document listener during grace', async t => {
  const server = createServer({command:process.execPath, preDrainMs:500});
  const base = await listen(t, server);
  const stopping = server.drain();
  await assert.rejects(server.probe(), {status:503});
  assert.equal((await fetch(base + '/readyz')).status, 503);
  assert.equal((await fetch(base + '/hum.js')).status, 200);
  await stopping;
});

test('embedded hosts reject an unbounded or fractional pre-drain grace', () => {
  for (const preDrainMs of [-1, 60_001, 0.5, NaN, Infinity]) {
    assert.throws(() => createServer({command:process.execPath, preDrainMs}), /pre-drain/i);
  }
});

test('readiness stays closed before a required preflight and after a failed first probe', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-first-probe-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const gate = join(dir, 'down'); writeFileSync(gate, '');
  const server = createServer({command:process.execPath, args:['-e', sqlRouter, join(dir,'attempts'), gate],
    metrics:true, database:join(dir, 'app.sqlite'), preDrainMs:60_000});
  const base = await listen(t, server);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/readyz')).status, 503);
  const first = server.probe();
  await assert.rejects(first);
  rmSync(gate);
  assert.equal(server.probe(), first);
  assert.equal((await fetch(base + '/readyz')).status, 503);
  const stopping = server.drain();
  assert.equal(server.listening, false);
  await stopping;
});

test('a durable router recovers after failed re-probes without replaying an interrupted write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-recover-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const journal = join(dir, 'attempts'), gate = join(dir, 'outage');
  const server = createServer({command:process.execPath, args:['-e', sqlRouter, journal, gate],
    database:join(dir, 'app.sqlite'), metrics:true});
  const base = await listen(t, server);
  assert.equal(await server.probe(), 'http');
  assert.equal((await fetch(base + '/readyz')).status, 200);
  assert.equal(await (await fetch(base + '/stored', {method:'PUT'})).text(), '1');
  assert.ok((await fetch(base + '/write', {method:'POST'})).status >= 500);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/readyz')).status, 503);
  await until(async () => /^hum_recovery_attempts_total [2-9]/m.test(await (await fetch(base + endpoint)).text()));
  const down = await (await fetch(base + endpoint)).text();
  assert.match(down, /^hum_recovery_failures_total [1-9]/m);
  assert.match(down, /^hum_dependency_recovery_failures_total\{dependency="pool"\} [1-9]/m);
  assert.match(down, /^hum_dependency_recovery_attempts_total\{dependency="pool"\} [2-9]/m);
  assert.doesNotMatch(down, /dependency="redis"/);
  assert.match(down, /^hum_last_healthy_timestamp_seconds [1-9]/m);
  assert.match(down, /^hum_dependency_up\{dependency="worker"\} 0$/m);
  assert.match(down, /^hum_dependency_up\{dependency="sql"\} 0$/m);
  assert.equal((await fetch(base + '/write', {method:'POST'})).status, 503);
  rmSync(gate);
  await until(async () => (await fetch(base + '/readyz')).status === 200);
  assert.deepEqual(await (await fetch(base + '/stored')).json(), [{value:71}]);
  const up = await (await fetch(base + endpoint)).text();
  assert.match(up, /^hum_dependency_up\{dependency="sql"\} 1$/m);
  assert.match(up, /^hum_recoveries_total 1$/m);
  assert.match(up, /^hum_dependency_recoveries_total\{dependency="pool"\} 1$/m);
  assert.equal(readFileSync(journal, 'utf8'), 'attempt\n');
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
  const base = await serve(t, 'server', undefined, {metrics: true, keys, instanceId:'replica-west'});
  const headers = {Authorization: `Bearer ${key}`};
  const denied = await fetch(base + endpoint);
  assert.equal(denied.status, 401);
  assert.doesNotMatch(await denied.text(), /replica-west/);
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
  assert.match(metrics, /^hum_instance_info\{instance_id="replica-west"\} 1$/m);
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
  assert.match(inFlight, /^hum_http_queued 0$/m); // An incomplete body does not hold a place in the worker queue.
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
  const log = [], spans = [];
  const url = await collector(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    spans.push(...JSON.parse(text).resourceSpans[0].scopeSpans[0].spans);
    res.writeHead(200, {'Content-Type':'application/json'}).end('{}');
  });
  const server = createServer({command: resolve('hum'), args: ['worker', 'examples/gateway'], metrics: true,
    otlpTracesUrl:url, log: e => log.push(e)});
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
  const pending = request(origin + '/private-target?q=private-query', {method:'POST', headers:{
    Expect:'100-continue', 'Content-Type':'application/json', 'Content-Length':20}});
  const abortedRequest = once(pending, 'error');
  const accepted = once(pending, 'continue');
  pending.flushHeaders();
  await accepted;
  pending.destroy();
  await abortedRequest;
  await until(() => log.some(e => e.outcome === 'disconnected' && e.method === 'POST'));
  const stream = await fetch(origin + '/events');
  assert.equal(stream.status, 200);
  const metrics = await (await fetch(origin + endpoint)).text();
  assert.match(metrics, /^hum_http_requests_in_flight 1$/m);
  assert.match(metrics, /^hum_http_requests_total\{method="POST",status="499"\} 1$/m);
  assert.match(metrics, /^hum_http_admitted 0$/m);
  await server.drain();
  const ended = log.filter(e => e.requestId === stream.headers.get('x-request-id'));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].outcome, 'disconnected');
  assert.equal(ended[0].status, 499);
  assert.equal(log.filter(e => e.status === 101).length, 1);
  const spanFor = id => spans.find(s => s.attributes.some(a => a.key === 'hum.request_id' && a.value.stringValue === id));
  const statusOf = span => span.attributes.find(a => a.key === 'http.response.status_code')?.value.intValue;
  const streamSpan = spanFor(ended[0].requestId);
  const aborted = spanFor(log.find(e => e.method === 'POST' && e.outcome === 'disconnected').requestId);
  assert.equal(statusOf(spanFor(upgraded[0].requestId)), '101');
  assert.equal(statusOf(streamSpan), '200');
  assert.equal(statusOf(aborted), undefined);
  for (const span of [streamSpan, aborted]) {
    assert.equal(span.attributes.find(a => a.key === 'hum.outcome').value.stringValue, 'disconnected');
  }
  assert.doesNotMatch(JSON.stringify(spans), /private-|\/events|\/socket/);
});
