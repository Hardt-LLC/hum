import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../host/server.mjs';

function credentials(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-account-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const issue = name => execFileSync('./hum', ['key', name, keys], {encoding: 'utf8'}).trim();
  const alice = issue('alice'), bob = issue('bob');
  assert.ok(!readFileSync(keys, 'utf8').includes(alice));
  return {keys, alice, bob};
}

async function privateApp(t, options = {}) {
  const {keys, alice, bob} = credentials(t);
  const logs = [];
  const server = createServer({command: resolve('hum'), args: ['worker', 'examples/server'], database: ':memory:',
    workerEnv: process.env, keys, log: entry => logs.push(entry), ...options});
  t.after(() => server.drain());
  await server.probe();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = options.proxy?.origin ?? `http://hum-${port}.localhost:${port}`;
  const send = async (method, path, headers = {}, body = '') => {
    const req = request({host: '127.0.0.1', port, path, method, headers: {Host: new URL(origin).host, ...headers}});
    const pending = once(req, 'response');
    req.end(body);
    const [res] = await pending;
    let text = '';
    for await (const chunk of res) text += chunk;
    const cookie = res.headers['set-cookie']?.[0];
    return {status: res.statusCode, text, cookie, id: cookie?.split(';')[0]};
  };
  return {send, origin, port, alice, bob, logs};
}

const session = '/_hum/session';
const bearer = key => ({Authorization: `Bearer ${key}`});

test('only a verified key or current session enters a handler; login rotates the cookie and logout revokes it', async t => {
  const {send, origin, alice, bob, logs} = await privateApp(t, {maxPerUser: 1});
  const login = {Origin: origin, ...bearer(alice)};
  const status = async headers => (await send('GET', '/api/tasks', headers)).status;
  assert.equal(await status({'X-Hum-User': 'alice', 'X-Hum-Session': alice}), 401);
  assert.equal(await status(bearer('x'.repeat(43))), 401);
  assert.equal(await status({Authorization: [`Bearer ${alice}`, `Bearer ${bob}`]}), 401);
  assert.equal(await status(bearer(alice)), 200);
  assert.equal((await send('POST', session, bearer(alice))).status, 403);
  assert.equal((await send('POST', session, {...login, Origin: 'http://another.test'})).status, 403);
  const first = await send('POST', session, login);
  assert.equal(first.status, 204);
  assert.match(first.cookie, /HttpOnly/);
  assert.match(first.cookie, /SameSite=Strict/);
  assert.equal((await send('POST', session, login)).status, 429);
  const next = await send('POST', session, {...login, Cookie: first.id});
  assert.equal(next.status, 204);
  assert.notEqual(first.id, next.id);
  assert.equal(await status({Cookie: first.id}), 401);
  assert.equal(await status({Cookie: `${next.id}; ${next.id}`}), 401);
  const auth = {Cookie: next.id};
  assert.equal(await status(auth), 200);
  assert.equal(await status({...auth, ...bearer(bob)}), 401);
  const home = await send('GET', '/', {...auth, 'X-Hum-User': 'bob'});
  assert.match(home.text, /Signed in as alice/);
  assert.equal((await send('POST', '/tasks', {...auth, 'Content-Type': 'application/x-www-form-urlencoded'}, 'title=wrong')).status, 403);
  assert.equal((await send('DELETE', session, auth)).status, 403);
  const logout = await send('DELETE', session, {...auth, Origin: origin});
  assert.equal(logout.status, 204);
  assert.match(logout.cookie, /Max-Age=0/);
  assert.equal(await status(auth), 401);
  for (const secret of [alice, bob, next.id, first.id]) assert.ok(!(home.text + JSON.stringify(logs)).includes(secret));
});

test('an existing v1 worker still receives the account after a cookie login', async t => {
  const {send, alice, origin, port} = await privateApp(t, {command: process.execPath, args: ['-e', `
    process.stdout.write('http\\t1\\n');
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const fields = line.split('\\t');
      console.log(JSON.stringify({status: fields.length === 5 ? 200 : 400, kind: 'text',
        body: fields[2], title: '', allow: '', location: ''}));
    });
  `]});
  const shared = `127.0.0.1:${port}`;
  assert.equal((await send('POST', session, {Host: shared, Origin: `http://${shared}`, ...bearer(alice)})).status, 403);
  assert.equal((await send('GET', '/', {Host: shared, ...bearer(alice)})).status, 200);
  assert.equal((await send('GET', '/_hum/callback', bearer(alice))).text, 'alice');
  const login = await send('POST', session, {Origin: origin, ...bearer(alice)});
  const response = await send('GET', '/', {Cookie: login.id});
  assert.equal(response.status, 200);
  assert.equal(response.text, 'alice');
  assert.equal((await send('GET', '/', {Host: shared, Cookie: login.id})).status, 401);

  const upload = request({host: '127.0.0.1', port, path: '/', method: 'POST', signal: AbortSignal.timeout(2500)});
  const pending = once(upload, 'response');
  upload.write('unfinished');
  try {
    const [denied] = await pending;
    denied.resume();
    assert.equal(denied.statusCode, 401);
  } finally { upload.destroy(); }
});

test('absolute expiry releases capacity and cannot be extended by activity', async t => {
  const {send, origin, alice, bob} = await privateApp(t, {maxSessions: 1, sessionSeconds: 60});
  const start = performance.now();
  let elapsed = 0;
  t.mock.method(performance, 'now', () => start + elapsed);
  const login = key => send('POST', session, {Origin: origin, ...bearer(key)});
  const {id} = await login(alice);
  assert.equal((await login(bob)).status, 503);
  elapsed = 59999;
  assert.equal((await send('GET', '/api/tasks', {Cookie: id})).status, 200);
  elapsed++;
  assert.equal((await send('GET', '/api/tasks', {Cookie: id})).status, 401);
  assert.equal((await login(bob)).status, 204);
});

test('proxy identity cannot be switched by a different access key or session cookie', async t => {
  const proxy = {origin: 'https://board.test', secret: randomBytes(32).toString('hex')};
  const {send, alice, bob} = await privateApp(t, {proxy});
  const trusted = {Host: 'board.test', 'X-Hum-Proxy': proxy.secret, 'X-Hum-User': 'alice', Origin: proxy.origin};
  const form = {'Content-Type': 'application/x-www-form-urlencoded', ...trusted};
  assert.equal((await send('POST', session, form, `key=${bob}`)).status, 401);
  assert.equal((await send('POST', session, form, `key=${alice}&key=${alice}`)).status, 401);
  const auth = await send('POST', session, form, `key=${alice}`);
  assert.equal(auth.status, 303);
  assert.match(auth.cookie, /^__Host-/);
  assert.match(auth.cookie, /; Secure/);
  assert.equal((await send('GET', '/', {...trusted, Cookie: auth.id, 'X-Hum-User': 'bob'})).status, 401);
  assert.equal((await send('GET', '/', {...trusted, Cookie: auth.id})).status, 200);
});

test('malformed or missing access key configuration never starts an anonymous server', t => {
  const {keys} = credentials(t);
  const create = path => createServer({command: 'hum', keys: path});
  assert.throws(() => create(keys + '.missing'));
  for (const contents of ['', 'alice secret\n', `a ${'1'.repeat(64)}\nb ${'1'.repeat(64)}\n`]) {
    writeFileSync(keys, contents);
    assert.throws(() => create(keys));
  }
});
