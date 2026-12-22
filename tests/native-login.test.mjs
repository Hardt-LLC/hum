import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const login = '/_hum/native/login', logout = '/_hum/native/logout', session = '/_hum/native/session';
const form = {'Content-Type':'application/x-www-form-urlencoded'};
const bearer = key => ({Authorization:`Bearer ${key}`});

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function fixture(t, {ttl = 60, rate, enabled = true, persistent = false} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hum-login-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const keys = join(dir, 'keys');
  const key = randomBytes(32).toString('hex'), other = randomBytes(32).toString('hex');
  await writeFile(keys, `alice - ${key}\nalice operator ${other}\n`, {mode:0o600});
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HUM_')));
  Object.assign(env, {HUM_NATIVE_KEYS:keys, HUM_NATIVE_SESSION_TTL:String(ttl), HUM_NATIVE_WORKERS:'2'});
  if (enabled) env.HUM_NATIVE_LOGIN = '1';
  if (rate) env.HUM_NATIVE_RATE_LIMIT = String(rate);
  const store = join(dir, 'sessions');
  if (persistent) { await mkdir(store, {mode:0o700}); env.HUM_NATIVE_SESSION_DIR = store; }
  function launch(listen) {
    const child = spawn('./hum', ['native', 'examples/native', String(listen)], {env, stdio:['ignore','pipe','pipe']});
    let logs = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', s => { logs += s; });
    const stopped = once(child, 'close');
    t.after(async () => {
      child.kill(); await stopped;
      assert.ok(!logs.includes(key) && !logs.includes(other) && !/h[bs]1_[a-f0-9]{64}/.test(logs), 'logged a credential');
    });
    return {child, stopped};
  }
  let proc;
  async function stop() { proc.child.kill(); await proc.stopped; }
  async function refused() {
    // A free, different port ensures it is the store, not a socket collision, that refuses startup.
    const contender = launch(await freePort());
    const result = await Promise.race([contender.stopped, delay(20000, null, {ref:false})]);
    assert.ok(result && typeof result[0] === 'number' && result[0] !== 0, 'listener did not refuse startup');
  }
  function send(method, path, headers = {}, body = '', pause = false) {
    let finish;
    const reply = new Promise((resolve, reject) => {
      const req = http.request(origin + path, {method, headers, agent:false}, res => {
        let text = ''; res.setEncoding('utf8').on('data', s => { text += s; });
        res.on('end', () => resolve({status:res.statusCode, headers:res.headers, text}));
        res.on('error', reject);
      });
      req.on('error', reject);
      if (pause) { req.write(body.slice(0, 1)); finish = () => req.end(body.slice(1)); }
      else req.end(body);
    });
    return pause ? {reply, finish} : reply;
  }
  async function start() {
    proc = launch(port);
    const until = Date.now() + 20000;
    for (;;) {
      if (proc.child.exitCode !== null || proc.child.signalCode !== null || Date.now() >= until) throw Error('native listener did not start');
      try { assert.equal((await send('HEAD', '/')).status, 401); break; }
      catch (e) { if (!['ECONNREFUSED','ECONNRESET','EPIPE'].includes(e.code)) throw e; await delay(50); }
    }
  }
  await start();
  async function signIn(as = key, headers = {}) {
    const r = await send('POST', login, {...form, Origin:origin, ...headers}, `key=${as}`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, '/');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(!r.text.includes(as));
    const cookies = r.headers['set-cookie'];
    assert.equal(cookies?.length, 1);
    const [pair, ...rest] = cookies[0].split(/; */);
    const attrs = rest.map(x => x.toLowerCase());
    for (const attr of ['path=/', 'httponly', 'samesite=strict', `max-age=${ttl}`]) assert.ok(attrs.includes(attr));
    assert.ok(!attrs.some(x => x.startsWith('domain=')));
    assert.ok(new RegExp(`^hum_native_session_${port}=hb1_[a-f0-9]{64}$`).test(pair));
    return pair;
  }
  async function issue(as = key) {
    const r = await send('POST', session, bearer(as));
    assert.equal(r.status, 201);
    return JSON.parse(r.text).token;
  }
  return {key, other, keys, origin, send, signIn, issue, port, store, start, stop, refused};
}

test('a script-free browser can sign in, submit a form and sign out', {timeout:35000}, async t => {
  const {origin, key} = await fixture(t);
  const other = await fixture(t);
  const {chromium} = await import('playwright');
  const browser = await chromium.launch({channel:process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled:false,viewport:{width:360,height:740}});
  page.setDefaultTimeout(5000);
  await page.goto(origin + login);
  await page.getByLabel('Native key').fill(key);
  await page.getByRole('button',{name:'Sign in'}).click();
  await page.getByRole('heading',{name:'Native counter'}).waitFor();
  await page.goto(other.origin + login);
  await page.getByLabel('Native key').fill(other.key);
  await page.getByRole('button',{name:'Sign in'}).click();
  await page.waitForURL(other.origin + '/');
  await page.goto(origin);
  await page.getByRole('button',{name:'Increment and show JSON'}).click();
  await page.waitForURL(origin + '/api/count');
  await page.goto(origin);
  await page.getByText('Count: 1',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Sign out'}).click();
  await page.waitForURL(origin + login);
  assert.equal((await page.goto(origin + '/api/session')).status(),401);
  assert.equal((await page.goto(other.origin + '/api/session')).status(),200);
});

test('browser login is opt-in even with native bearer sessions enabled', {timeout:30000}, async t => {
  const {send, key} = await fixture(t, {enabled:false});
  assert.equal((await send('GET', login)).status, 401);
  assert.equal((await send('GET', login, bearer(key))).status, 404);
  const issued = await send('POST', session, bearer(key));
  assert.equal(issued.status, 201);
  assert.equal(issued.headers['set-cookie'], undefined);
});

test('native browser credentials are origin-bound, separate from bearer credentials, and revocable', {timeout:30000}, async t => {
  const {send, signIn, key, other, origin, port} = await fixture(t);
  const page = await send('GET', login);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.text, /type="password"/); assert.match(page.text, /name="key"/);
  assert.match(page.text, /method="post"/i); assert.ok(!page.text.includes(key));
  assert.equal(page.headers['set-cookie'], undefined);
  assert.match(page.text, /href="\/_hum\/native\/login\.css"/);
  assert.doesNotMatch(page.text, /<script|\/app\.css/);
  const css = await send('GET', login + '.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);
  assert.equal((await send('GET', login + '.css?x')).status, 400);
  for (const Origin of [undefined, 'null', 'https://' + new URL(origin).host, `http://localhost:${port}`, 'http://127.0.0.1:1']) {
    const h = Origin === undefined ? form : {...form, Origin};
    assert.equal((await send('POST', login, h, `key=${key}`)).status, 403);
  }
  assert.equal((await send('POST', login + '?next=/api/count', {...form, Origin:origin}, `key=${key}`)).status, 400);
  const rejected = await send('POST', login, {...form, Origin:origin}, 'key=' + '0'.repeat(64));
  assert.equal(rejected.status, 401); assert.equal(rejected.headers['set-cookie'], undefined);
  const c = await signIn(), op = await signIn(other);
  const browser = {Cookie:c}, write = {...browser, Origin:origin};
  const [name, token] = c.split('=');
  const handle = JSON.parse((await send('POST', session, bearer(key))).text).token;
  for (const headers of [bearer(token), bearer('hs1_' + token.slice(4)), {Cookie:`${name}=${key}`},
    {Cookie:`${name}=${handle}`}, {Cookie:`${name}=hb1_${handle.slice(4)}`}, {...browser, ...bearer(other)},
    {Cookie:`${c}; ${op}`}, {...browser, Host:`localhost:${port}`}, {...browser, Host:'127.0.0.1:1'}]) {
    assert.ok([400,401,403].includes((await send('GET', '/api/session', headers)).status));
  }
  assert.equal((await send('GET', '/api/session', {Cookie:`other=1; ${c}`})).text, '"alice"');
  assert.match((await send('GET', '/', browser)).text, /action="\/_hum\/native\/logout"/);
  for (const credential of [key, handle]) assert.doesNotMatch((await send('GET', '/', bearer(credential))).text, /Sign out/);
  assert.equal((await send('GET', '/api/access/bob', browser)).status, 403);
  assert.equal((await send('GET', '/api/access/bob', {Cookie:op})).status, 200);
  assert.equal((await send('POST', login, {...form, ...write}, `key=${other}`)).status, 409);
  assert.equal((await send('POST', login, {...form, Origin:origin, Cookie:`${name}=${handle}`}, `key=${other}`)).status, 401);
  assert.equal((await send('POST', '/_hum/native/%6cogin', {...form, ...write}, `key=${other}`)).status, 400);
  for (const [path, method] of [['/api/count','POST'], [session,'DELETE'], [logout,'POST']]) {
    assert.equal((await send(method, path, browser)).status, 403);
    assert.equal((await send(method, path, {...browser, Origin:'http://localhost:1'})).status, 403);
  }
  assert.equal((await send('GET', '/api/count', browser)).text, '0');
  assert.equal((await send('POST', '/api/count', write)).text, '1');
  assert.equal((await send('GET', logout, browser)).status, 405);
  assert.equal((await send('POST', session, write)).status, 403);
  const out = await send('POST', logout, write);
  assert.equal(out.status, 303);
  assert.match(out.headers['set-cookie']?.[0] ?? '', /Max-Age=0/i);
  assert.equal((await send('GET', '/api/session', browser)).status, 401);
  const replacement = await signIn(key, browser); // a server-revoked cookie does not strand the login form
  assert.equal((await send('DELETE', session, {Cookie:replacement, Origin:origin})).status, 204);
  assert.equal((await send('GET', '/api/session', {Cookie:replacement})).status, 401);
  const final = await signIn();
  assert.equal((await send('DELETE', session + 's', bearer(key))).status, 204);
  assert.equal((await send('GET', '/api/session', {Cookie:final})).status, 401);
  assert.equal((await send('GET', '/api/session', bearer(handle))).status, 401);
  assert.equal((await send('GET', '/api/session', {Cookie:op})).status, 200);
});

test('without a session directory both kinds of credentials die with the process', {timeout:60000}, async t => {
  const f = await fixture(t);
  const cookie = {Cookie:await f.signIn()}, token = bearer(await f.issue());
  await f.stop(); await f.start();
  for (const auth of [cookie, token]) assert.equal((await f.send('GET', '/api/session', auth)).status, 401);
});

test('durable sessions retain the issuing key, not its ordinal, and all revocations survive restart', {timeout:120000}, async t => {
  const f = await fixture(t, {persistent:true, ttl:300});
  const {send, issue, signIn, key, other, origin} = f;
  const user = bearer(await issue()), op = {Cookie:await signIn(other)};
  const retired = bearer(await issue()), loggedOut = {Cookie:await signIn()};
  assert.equal((await send('DELETE', session, retired)).status, 204);
  assert.equal((await send('POST', logout, {...loggedOut, Origin:origin})).status, 303);
  await f.refused();
  await f.stop();
  const snapshot = join(f.store, 'sessions.v1'), bytes = await readFile(snapshot);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  for (const secret of [key, other, user.Authorization.slice(-64), op.Cookie.slice(-64)]) assert.ok(!bytes.includes(secret));
  await writeFile(f.keys, `alice operator ${other}\nalice - ${key}\n`);
  await f.start();
  assert.equal((await send('GET', '/api/access/bob', user)).status, 403);
  assert.equal((await send('GET', '/api/access/bob', op)).status, 200);
  assert.equal((await send('GET', '/api/session', retired)).status, 401);
  assert.equal((await send('GET', '/api/session', loggedOut)).status, 401);
  assert.equal((await send('DELETE', session + 's', bearer(key))).status, 204);
  await f.stop(); await f.start();
  assert.equal((await send('GET', '/api/session', user)).status, 401);
  assert.equal((await send('GET', '/api/session', op)).status, 200);
});

test('durable sessions cannot acquire a renamed account or changed role, or survive a rekey', {timeout:120000}, async t => {
  const f = await fixture(t, {persistent:true, ttl:300});
  const token = bearer(await f.issue()), browser = {Cookie:await f.signIn(f.other)};
  await f.stop();
  const fresh = randomBytes(32).toString('hex');
  await writeFile(f.keys, `bob - ${f.key}\nalice - ${f.other}\n`);
  await f.start();
  for (const auth of [token, browser]) assert.equal((await f.send('GET', '/api/session', auth)).status, 401);
  const renamed = bearer(await f.issue());
  await f.stop();
  await writeFile(f.keys, `bob - ${fresh}\nalice operator ${f.other}\n`);
  await f.start();
  assert.equal((await f.send('GET', '/api/session', renamed)).status, 401);
  assert.equal((await f.send('GET', '/api/session', browser)).status, 401, 'restoring an old mapping must not revive its cookie');
  assert.equal((await f.send('GET', '/api/session', bearer(await f.issue(fresh)))).text, '"bob"');
});

test('durable sessions fail closed when a revocation cannot be committed', {timeout:35000}, async t => {
  const f = await fixture(t, {persistent:true, enabled:false});
  const token = bearer(await f.issue());
  await mkdir(join(f.store, 'sessions.tmp'));
  assert.equal((await f.send('DELETE', session, token)).status, 503);
  assert.equal((await f.send('GET', '/api/session', token)).status, 503);
  assert.equal((await f.send('POST', session, bearer(f.key))).status, 503);
});

test('durable expiry includes downtime; a damaged snapshot never seeds a new listener', {timeout:90000}, async t => {
  const f = await fixture(t, {persistent:true, ttl:1});
  const token = bearer(await f.issue());
  await f.stop(); await delay(1100); await f.start();
  assert.equal((await f.send('GET', '/api/session', token)).status, 401);
  await f.stop();
  const path = join(f.store, 'sessions.v1'), original = await readFile(path);
  // Keep the file well-formed while changing its checksum.
  const end = original.indexOf(10) - 1;
  original[end] = original[end] === 48 ? 49 : 48;
  await writeFile(path, original);
  await f.refused();
  assert.deepEqual(await readFile(path), original);
});

test('expiry is rechecked before a fragmented cookie mutation can run', {timeout:30000}, async t => {
  const {signIn, send, key, origin} = await fixture(t, {ttl:1});
  const Cookie = await signIn();
  const pending = send('POST', '/api/count', {Cookie, Origin:origin, 'Content-Length':'2', 'Content-Type':'text/plain'}, 'xy', true);
  await delay(1100); pending.finish();
  assert.equal((await pending.reply).status, 401);
  assert.equal((await send('GET', '/api/count', bearer(key))).text, '0');
});

test('login failures are bounded separately from authenticated quota; logout survives exhaustion', {timeout:30000}, async t => {
  const {send, signIn, origin, key, other} = await fixture(t, {rate:2});
  const Cookie = await signIn();
  const headers = {Cookie, Origin:origin};
  assert.equal((await send('POST', '/api/count', headers)).text, '1');
  assert.equal((await send('GET', '/api/count', bearer(key))).status, 429);
  for (let i = 0; i < 16; ++i) assert.equal((await send('POST', login, {...form, Origin:origin}, 'key=' + '0'.repeat(64))).status, 401);
  assert.equal((await send('POST', login, {...form, Origin:origin}, 'key=' + other)).status, 429);
  assert.equal((await send('GET', '/api/count', bearer(other))).status, 200);
  assert.equal((await send('POST', logout, headers)).status, 303);
  assert.equal((await send('GET', '/api/session', {Cookie})).status, 401);
});
