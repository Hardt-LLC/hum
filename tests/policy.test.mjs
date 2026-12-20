import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createPolicy } from '../host/policy.mjs';

const origin = 'https://hum.example:8443';
const secret = '2a'.repeat(32);
const principal = 'Team.A_1+On-Call@example.org';

// Use Node's wire parser, including mixed-case duplicate field lines. Its
// normalized `headers` alone would hide some duplicates (notably Host).
async function boundary(t, publicOrigin = origin) {
  const policy = createPolicy({ origin: publicOrigin, secret });
  const server = createServer((req, res) => res.end(JSON.stringify(policy.authenticate(req))));
  server.maxHeadersCount = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = { Host: new URL(publicOrigin).host, 'X-Hum-User': principal, 'X-Hum-Proxy': secret };
  return (method, changes = {}) => new Promise((resolve, reject) => {
    const headers = [];
    for (const [name, value] of Object.entries({ ...base, ...changes })) {
      if (value !== undefined) headers.push(name, value);
    }
    const req = request({ hostname: '127.0.0.1', port: server.address().port, method, headers, agent: false }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('error', reject);
      res.on('end', () => resolve(body));
    });
    req.on('error', reject).end();
  });
}

test('configuration rejects non-origin URLs, malformed secrets and invalid budgets without exposing values', () => {
  for (const invalid of [
    ...['http://hum.example', 'https://user@hum.example', 'https://@hum.example', origin + '/',
      origin + '/.', origin + '?', origin + '#', 'https://h\rum.example', origin + '\n',
      'https://HUM.example', 'https://hum.example:0443', 'https://hum.example,alias', 'not a URL'].map(origin => ({ origin })),
    ...[secret + '\n', secret.toUpperCase(), 'g'.repeat(64), secret.slice(1), Buffer.from(secret)].map(secret => ({ secret })),
    ...[0, -1, 1.5, Infinity, '2'].map(requestsPerMinute => ({ requestsPerMinute })),
    { origin: `https://user:${secret}@` },
  ]) {
    assert.throws(() => createPolicy({ origin, secret, ...invalid }), e => e instanceof Error && !inspect(e).includes(secret));
  }
});

test('a verified request returns the exact principal and ignores forwarded authority or identity', async t => {
  const send = await boundary(t);
  assert.equal(await send('GET', { Referer: 'https://sso.example/', 'Sec-Fetch-Site': 'none' }), JSON.stringify(principal));
  assert.equal(await send('POST', { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-Hum-User': 'a'.repeat(128) }), JSON.stringify('a'.repeat(128)));
  assert.equal(await send('GET', { Origin: origin, Forwarded: 'host=other.example;proto=http', 'X-Forwarded-User': 'Other' }), JSON.stringify(principal));
  for (const changes of [
    { Host: 'other.example:8443', 'X-Forwarded-Host': 'hum.example:8443' }, { Host: 'hum.example' },
    { 'X-Hum-User': undefined, 'X-Forwarded-User': principal }, { 'X-Hum-Proxy': undefined },
    ...['', 'two users', 'a'.repeat(129), 'é', 'domain/user'].map(user => ({ 'X-Hum-User': user })),
    ...[secret.toUpperCase(), '2b'.repeat(32), secret.slice(1)].map(key => ({ 'X-Hum-Proxy': key })),
  ]) assert.equal(await send('GET', changes), 'null');
});

test('default HTTPS port can be explicit in configuration, Host or Origin', async t => {
  const send = await boundary(t, 'https://hum.example:443');
  assert.equal(await send('POST', { Origin: 'https://hum.example' }), JSON.stringify(principal));
  assert.equal(await send('POST', { Host: 'hum.example:443', Origin: 'https://hum.example:443' }), JSON.stringify(principal));
  assert.equal(await send('GET', { Host: 'hum.example:444' }), 'null');
});

test('even identical repeated or comma-joined security headers are ambiguous', async t => {
  const send = await boundary(t);
  for (const [name, value] of Object.entries({ Host: 'hum.example:8443', 'X-Hum-Proxy': secret, 'X-Hum-User': principal, Origin: origin })) {
    assert.equal(await send('POST', { Origin: origin, [name.toLowerCase()]: value }), 'null', `duplicate ${name}`);
    assert.equal(await send('POST', { Origin: origin, [name]: `${value}, ${value}` }), 'null', `joined ${name}`);
  }
});

test('unsafe methods need an Origin; a conflicting origin or cross-site fetch is always rejected', async t => {
  const send = await boundary(t);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(await send(method), 'null');
    assert.equal(await send(method, {Origin: origin}), JSON.stringify(principal));
  }
  for (const method of ['GET', 'OPTIONS']) assert.equal(await send(method), JSON.stringify(principal));
  for (const method of ['GET', 'POST', 'PATCH']) {
    for (const value of ['', 'null', origin + '/', 'https://hum.example', 'https://another.example:8443']) {
      assert.equal(await send(method, { Origin: value }), 'null');
    }
    assert.equal(await send(method, { Origin: origin, 'Sec-Fetch-Site': 'cross-site' }), 'null');
    assert.equal(await send(method, { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'sec-fetch-site': 'cross-site' }), 'null');
  }
});

test('independent first-request windows expire at their own deadline; denials do not postpone it', t => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const { admit } = createPolicy({ origin, secret, requestsPerMinute: 2 });
  assert.equal(admit('Sam'), 0);
  assert.equal(admit('Sam'), 0);
  assert.equal(admit('Sam'), 60);
  now += 55_500;
  assert.equal(admit('sam'), 0);
  assert.equal(admit('Sam'), 5);
  assert.equal(admit('sam'), 0);
  now += 4_499;
  assert.equal(admit('Sam'), 1);
  now += 1;
  assert.equal(admit('Sam'), 0);
  assert.equal(admit('sam'), 56);
});

test('when all identity slots are live, new IDs wait without evicting existing budgets', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { admit } = createPolicy({ origin, secret, requestsPerMinute: 2 });
  assert.equal(admit('first'), 0);
  assert.equal(admit('first'), 0);
  now += 1_250;
  assert.equal(admit('second'), 0);
  let wait = 0;
  for (let i = 0; i < 16_384 && wait === 0; i++) wait = admit(`new-${i}`);
  assert.equal(wait, 59);
  assert.equal(admit('first'), 59);
  assert.equal(admit('second'), 0);
  now = 60_000;
  assert.equal(admit('replacement'), 0);
  assert.equal(admit('second'), 2);
  assert.equal(admit('first'), 2);
});
