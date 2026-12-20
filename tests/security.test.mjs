import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPolicy } from '../host/policy.mjs';
import { createSecurity } from '../host/security.mjs';

const client = 'https://console.example', origin = 'https://board.example', secret = '54'.repeat(32);
const cross = { Origin: client, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' };
const preflight = { ...cross, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'Authorization, Content-Type' };

// Run the middleware on actual IncomingMessage objects, including duplicate wire fields.
async function listen(t, options, http = true) {
  const security = createSecurity(options);
  const server = createServer((req, res) => {
    security.headers(res);
    try {
      const user = security.authorize(req, res, req.url.split('?', 1)[0], http);
      if (user === null) return;
      const retry = security.admit(user);
      if (retry) res.writeHead(429, {'Retry-After': retry}).end();
      else res.end(user);
    } catch (e) { res.writeHead(e.status ?? 500).end(e.message); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const host = options.policy ? 'board.example' : `127.0.0.1:${port}`;
  const base = options.policy ? {Host: host, 'X-Hum-User': 'Alice', 'X-Hum-Proxy': secret} : {Host: host};
  async function send(method, changes = {}, path = '/tasks') {
    const headers = Object.entries({...base, ...changes}).filter(([,v]) => v !== undefined).flat();
    const req = request({hostname: '127.0.0.1', port, method, path, headers, agent: false});
    const pending = once(req, 'response');
    req.end();
    const [res] = await pending;
    let text = '';
    for await (const chunk of res) text += chunk;
    return {status: res.statusCode, headers: res.headers, text};
  }
  return {send, host};
}

test('credentialless CORS preflight and actual request use an exact origin, not an access grant', async t => {
  const {send} = await listen(t, {corsOrigins: [client], policy: createPolicy({origin, secret})});
  const r = await send('OPTIONS', preflight);
  assert.equal(r.status, 204);
  assert.equal(r.text, '');
  assert.equal(r.headers['access-control-allow-origin'], client);
  assert.ok(r.headers['access-control-allow-methods'].split(/, */).includes('PATCH'));
  assert.ok(r.headers['access-control-allow-headers'].toLowerCase().split(/, */).includes('authorization'));
  assert.match(r.headers.vary, /origin/i);
  assert.equal(r.headers['access-control-allow-credentials'], undefined);
  const actual = await send('PATCH', {...cross, Authorization: 'Bearer example'});
  assert.equal(actual.text, 'Alice');
  assert.equal(actual.headers['access-control-allow-origin'], client);
  assert.equal(actual.headers['access-control-allow-credentials'], undefined);
  assert.match(actual.headers['access-control-expose-headers'], /retry-after/i);
  assert.equal((await send('GET')).headers['access-control-allow-origin'], undefined);
  assert.equal((await send('GET', cross, '/app.js')).headers['access-control-allow-origin'], client);
  for (const overrides of [{Host: 'elsewhere.example', 'X-Forwarded-Host': 'board.example'},
    {'X-Hum-Proxy': undefined}, {'X-Hum-User': undefined, 'X-Forwarded-User': 'Alice'}]) {
    for (const method of ['OPTIONS', 'GET']) {
      const denied = await send(method, {...(method === 'OPTIONS' ? preflight : cross), ...overrides});
      assert.equal(denied.status, 403);
      assert.equal(denied.headers['access-control-allow-origin'], undefined);
    }
  }
});

test('CORS refuses unknown or ambiguous origins, methods and request headers', async t => {
  const {send} = await listen(t, {corsOrigins: [client]});
  for (const changes of [
    {Origin: 'null'}, {Origin: client + '.example'}, {Origin: client + ':8443'}, {origin: client},
    {'Access-Control-Request-Method': undefined}, {'Access-Control-Request-Method': 'TRACE'},
    {'Access-Control-Request-Headers': 'Content-Type, X-Hum-User'}, {'access-control-request-headers': 'authorization'},
    {'Access-Control-Request-Headers': 'Cookie'}, {'Access-Control-Request-Private-Network': 'true'},
    {'Sec-Fetch-Site': 'bogus'}, {'sec-fetch-site': 'cross-site'}, {'Sec-Fetch-Mode': 'navigate'},
    {Cookie: 'another=1'}, {Host: 'elsewhere.test', 'X-Forwarded-Host': 'localhost'},
  ]) {
    const r = await send('OPTIONS', {...preflight, ...changes});
    assert.equal(r.status, 403, JSON.stringify(changes));
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    assert.equal(r.headers['x-frame-options'], 'DENY');
  }
});

test('cross-origin access is opt-in and excludes sessions, live documents and upgrades', async t => {
  const {send} = await listen(t, {corsOrigins: [client]});
  const denied = async (method, changes, path) => {
    const r = await send(method, changes, path);
    assert.equal(r.status, 403);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  };
  for (const path of ['/_hum/session', '/_hum', '/_hum/close', '/_hum/metrics', '/readyz', '/healthz', '/hum.js']) {
    await denied('POST', cross, path);
    await denied('OPTIONS', preflight, path);
  }
  for (const extra of [{Cookie: 'hum=example'}, {'X-Hum-Session': 'example'}, {Upgrade: 'websocket'}, {Accept: 'text/event-stream'}]) {
    await denied('GET', {...cross, ...extra}, '/events');
  }
  for (const [options, http] of [[{}, true], [{corsOrigins: [client]}, false]]) {
    const boundary = await listen(t, options, http);
    assert.equal((await boundary.send('GET', cross)).status, 403);
  }
});

test('local native clients can write without Origin; cookies and browser mutations need same-origin evidence', async t => {
  const {send, host} = await listen(t, {access: true, corsOrigins: [client]});
  assert.equal((await send('PUT')).status, 200);
  assert.equal((await send('GET', {Upgrade: 'websocket'})).status, 200);
  assert.equal((await send('GET', {Upgrade: 'websocket', Cookie: 'hum=example'})).status, 403);
  const proxy = await listen(t, {policy: createPolicy({origin, secret})});
  assert.equal((await proxy.send('GET', {Upgrade: 'websocket'})).status, 403);
  assert.equal((await proxy.send('GET', {Upgrade: 'websocket', Origin: origin})).status, 200);
  for (const [path, headers] of [['/tasks', {Cookie: 'hum=example'}], ['/_hum/session', {}],
    ['/tasks', {'Sec-Fetch-Site': 'same-site'}], ['/tasks', {...cross, Cookie: 'hum=example'}],
    ['/tasks', {Origin: `http://${host}`, 'Sec-Fetch-Site': 'cross-site'}]]) {
    assert.equal((await send('POST', headers, path)).status, 403);
  }
  assert.equal((await send('DELETE', {Cookie: 'hum=example', Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin'}, '/_hum/session')).status, 200);
});

test('verified identities and server instances have independent quotas; denied identities cannot consume them', async t => {
  const options = () => ({policy: createPolicy({origin, secret, requestsPerMinute: 1}), corsOrigins: [client]});
  const {send} = await listen(t, options());
  assert.equal((await send('GET', {...cross, 'X-Hum-Proxy': undefined})).status, 403);
  assert.equal((await send('GET', cross)).status, 200);
  const limited = await send('GET', {...cross, 'X-Forwarded-For': '192.0.2.7'});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(limited.headers['access-control-allow-origin'], client);
  assert.equal((await send('GET', {...cross, 'X-Hum-User': 'Bob'})).status, 200);
  assert.equal((await (await listen(t, options())).send('GET', cross)).status, 200);
  const local = await listen(t, {requestsPerMinute: 1});
  assert.equal((await local.send('GET')).status, 200);
  assert.equal((await local.send('GET', {'X-Hum-User': 'Alice'})).status, 429);
});

test('configuration rejects patterns, non-serialized origins and invalid budgets', () => {
  for (const corsOrigins of ['*', ['*'], ['https://*.example'], ['null'], ['file://example'], ['https://u@example'],
    ['https://example/'], ['https://example?'], ['https://example,alias'], ['https://example\n']]) {
    assert.throws(() => createSecurity({corsOrigins}));
  }
  for (const requestsPerMinute of [0, -1, 0.5, '5', Infinity]) assert.throws(() => createSecurity({requestsPerMinute}));
});

test('compiled server charges the authenticated account, not the local transport or a claimed name', async t => {
  const {serve} = await import('./serve.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hum-quota-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const issue = who => execFileSync('./hum', ['key', who, keys], {encoding: 'utf8'}).trim();
  const alice = issue('Alice'), bob = issue('Bob'), local = issue('local');
  const base = await serve(t, 'server', undefined, {keys, requestsPerMinute: 1, corsOrigins: [client]});
  const get = (key, path, headers = {}) => fetch(base + path, {headers: {...cross, Authorization: `Bearer ${key}`, ...headers}});
  const missing = await get(alice, '/not-a-route');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('access-control-allow-origin'), client);
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
  const limited = await get(alice, '/api/tasks', {'X-Hum-User': 'Bob'});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await get(bob, '/api/tasks')).status, 200);
  assert.equal((await fetch(base + '/api/tasks', {method: 'OPTIONS', headers: preflight})).status, 204);
  assert.equal((await get(local, '/api/tasks')).status, 200);
  const login = await fetch(base + '/', {headers: {Accept: 'text/html'}, redirect: 'manual'});
  assert.equal(login.status, 429);
  assert.ok(Number(login.headers.get('retry-after')) > 0);
});
