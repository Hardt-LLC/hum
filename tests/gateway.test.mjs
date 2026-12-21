import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serve } from './serve.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

test('server metadata matches the live grouped API including captures and non-200 success codes', async t => {
  const base = await serve(t, 'server', undefined, {readers: 1});
  const response = await fetch(base + '/openapi.json');
  assert.equal(response.status, 200);
  const api = await response.json();
  assert.match(api.openapi, /^3\.1\./);
  const collection = api.paths['/api/tasks'];
  const item = api.paths['/api/tasks/{id}'];
  assert.deepEqual(Object.keys(item).sort(), ['delete', 'get', 'patch']);
  assert.equal(collection.get.parameters.find(p => p.name === 'state').in, 'query');
  assert.ok(collection.post.responses['201']);
  assert.ok(item.delete.responses['204']);
  const patch = item.patch;
  assert.ok(patch.parameters.some(p => p.name === 'id' && p.in === 'path' && p.required));
  const schema = patch.requestBody.content['application/json'].schema;
  assert.deepEqual(schema.required, ['done']);
  assert.equal(schema.properties.done.type, 'boolean');
  for (const [path, route, status] of [['/tasks', '/tasks', 415], ['/tasks/1', '/tasks/{id}', 415],
    ['/tasks/bad', '/tasks/{id}', 400]]) {
    const result = await fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
    assert.equal(result.status, status);
    const contract = api.paths[route].post.responses[status].content['application/json'].schema;
    assert.deepEqual(contract.required, ['error']);
    assert.equal(typeof (await result.json()).error, 'string');
  }
  const docs = await fetch(base + '/docs');
  assert.match(docs.headers.get('content-security-policy'), /script-src 'none'/);
  const html = await docs.text();
  assert.match(html, /\/api\/tasks\/\{id\}/);
  assert.match(html, /href="\/openapi.json"/);
  assert.doesNotMatch(html, /<script/);
  assert.equal(await (await fetch(base + '/docs', {method: 'HEAD'})).text(), '');
});

test('an opted-in HTTP page allows only its nonce-bearing module, never a foreign load or a write', async t => {
  const pageScript = fileURLToPath(new URL('../examples/relay/app.js', import.meta.url));
  const foreign = 'https://reader.example';
  const base = await serve(t, 'relay', undefined, {pageScript, corsOrigins:[foreign]});
  const nonce = async () => {
    const page = await fetch(base);
    const policy = page.headers.get('content-security-policy');
    const [, token] = /script-src 'nonce-([a-zA-Z0-9+/=]+)';/.exec(policy);
    assert.ok((await page.text()).includes(`<script type="module" src="/app.js" nonce="${token}"></script>`));
    return token;
  };
  assert.notEqual(await nonce(), await nonce());
  const script = await fetch(base + '/app.js');
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.equal(await script.text(), await readFile(pageScript, 'utf8'));
  assert.equal((await fetch(base + '/app.js', {method:'HEAD'})).status, 200);
  assert.equal((await fetch(base + '/app.js', {method:'POST'})).status, 405);
  assert.equal((await fetch(base + '/app.js', {headers:{Origin:foreign}})).status, 403);
});

test('a client cannot forge a host upload from a private media type', async t => {
  const base = await serve(t, 'gateway');
  for (const body of ['', '{"id":"not-on-disk"}']) {
    const denied = await fetch(base + '/files', {method: 'POST', headers: {'Content-Type': 'hum/upload'}, body});
    assert.equal(denied.status, 415);
  }
  const invalid = await fetch(base + '/files', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
  assert.equal(invalid.status, 415);
});

test('public gateway clients cannot read or publish staff announcements by naming a role', async t => {
  const base = await serve(t, 'gateway');
  for (const method of ['GET', 'HEAD', 'POST']) {
    const reply = await fetch(base + '/staff/events?roles=editor,publisher&session=true', {method,
      headers: {'X-Hum-User': 'editor', 'X-Hum-Roles': 'editor,publisher'}, body: method === 'POST' ? 'notice' : undefined});
    assert.equal(reply.status, 401);
  }
});
test('gateway help charges cache hits and HEAD to the same anonymous window', async t => {
  const base = await serve(t, 'gateway');
  const path = '/help/upload';
  const first = await fetch(base + path);
  assert.equal(first.status, 200);
  const help = await first.text();
  assert.match(help, /upload/i);
  assert.equal(await (await fetch(base + path + '?user=reader')).text(), help);
  const head = await fetch(base + path, {method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const limited = await fetch(base + '/help/download', {headers: {'X-Hum-User': 'another'}});
  assert.equal(limited.status, 429);
  assert.equal(typeof (await limited.json()).error, 'string');
  assert.equal((await fetch(base + '/')).status, 200);
});

test('invalid socket messages return validation errors rather than publishing', async t => {
  const base = await serve(t, 'gateway');
  for (const [type, body] of [['application/json', '{"message":"hello"}'], ['text/plain', ''],
    ['text/plain', 'é'.repeat(513)]]) {
    const reply = await fetch(base + '/socket', {method: 'POST', headers: {'Content-Type': type}, body});
    assert.equal(reply.status, 422);
    assert.equal(typeof (await reply.json()).error, 'string');
  }
});
