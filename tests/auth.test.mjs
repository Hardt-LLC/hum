import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../host/server.mjs';
import { createFiles } from '../host/files.mjs';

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
  return {send, origin, port, alice, bob, logs, server};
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

test('hosted roles belong to a single key and its session, not all keys with the same user ID', async t => {
  const {keys, alice} = credentials(t);
  const issue = roles => execFileSync('./hum', ['key', 'alice', keys, '--roles', roles], {encoding:'utf8', stdio:'pipe'}).trim();
  const editor = issue('editor'), writer = issue('editor,publisher');
  const original = readFileSync(keys);
  for (const roles of ['', 'editor,', 'editor,editor', 'not a role', 'a'.repeat(49), 'x\ny', Array.from({length:17}, (_, i) => `r${i}`).join(',')]) {
    assert.throws(() => issue(roles), /cannot issue/i);
    assert.deepEqual(readFileSync(keys), original);
  }
  const {send, origin} = await privateApp(t, {keys, args:['worker', 'examples/gateway']});
  const path = '/staff/events';
  assert.equal((await send('HEAD', path, {...bearer(alice), 'X-Hum-Roles':'editor,publisher'})).status, 403);
  assert.equal((await send('HEAD', path, bearer(editor))).status, 200);
  for (const [key, expected] of [[editor, 403], [writer, 204], [alice, 403]]) {
    const login = await send('POST', session, {Origin:origin, ...bearer(key)});
    assert.equal(login.status, 204);
    const result = await send('POST', path, {Origin:origin, Cookie:login.id, 'Content-Type':'text/plain'}, 'Release');
    assert.equal(result.status, expected);
  }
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

test('password accounts persist, not sessions; duplicate or malformed signup cannot replace a password', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-password-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const accounts = join(dir, 'private', 'users.sqlite');
  const password = 'spaces + & café safely';
  const body = (action, secret = password) => new URLSearchParams({action, username: 'alice', password: secret}).toString();
  const start = async t => {
    const server = await privateApp(t, {keys: undefined, accounts});
    const post = (fields, headers) => server.send('POST', session,
      {'Content-Type': 'application/x-www-form-urlencoded', Origin: server.origin, ...headers}, fields);
    return {...server, post};
  };
  let first;
  await t.test('only a strict same-origin signup issues a session', async t => {
    const {post, send, logs} = await start(t);
    const html = {Accept: 'text/html'};
    assert.match((await send('GET', session + '?signup', html)).text, /autocomplete="new-password"/);
    assert.equal((await post(body('signup'), {Origin: 'https://example.test'})).status, 403);
    for (const invalid of [body('signup', 'short'), body('signup', 'x'.repeat(129)), body('signup') + '&username=bob',
      body('signup') + '&roles=moderator', body('signup') + '%FF', body('signup') + '%00', body('replace')]) {
      const res = await post(invalid, html);
      assert.equal(res.status, 422);
      assert.ok(!res.cookie && !res.text.includes(password));
    }
    const signup = await post(body('signup'));
    assert.equal(signup.status, 303);
    first = signup.id;
    assert.equal((await post(body('signup', 'not the right password'))).status, 409);
    assert.deepEqual(JSON.parse((await send('GET', session, {Cookie: first})).text), {user: 'alice'});
    assert.equal((await send('GET', '/', bearer('a'.repeat(43)))).status, 401);
    assert.ok(!JSON.stringify(logs).includes(password));
  });
  assert.equal(readFileSync(accounts).includes(password), false);
  await t.test('a restart requires the original password', async t => {
    const {post, send} = await start(t);
    assert.equal((await send('GET', session, {Cookie: first})).status, 401);
    const failure = await post(body('login', 'not the right password'), {Accept: 'text/html'});
    assert.equal(failure.status, 401);
    assert.ok(!failure.cookie && !failure.text.includes('not the right password'));
    const login = await post(body('login'));
    assert.equal(login.status, 303);
    assert.equal((await send('GET', '/api/tasks', {Cookie: login.id})).status, 200);
    assert.equal((await post('logout=1', {Cookie: login.id})).status, 303);
    assert.equal((await send('GET', session, {Cookie: login.id})).status, 401);
  });
});

test('graceful drain includes an accepted signup after its client disconnects', {timeout:15000}, async t => {
  const {createHook} = await import('node:async_hooks');
  const accounts = credentials(t).keys + '.accounts';
  const config = {keys:undefined, accounts};
  const {server, origin, port} = await privateApp(t, config);
  const fields = 'username=writer&password=save+this+account';
  const started = Promise.withResolvers();
  const hook = createHook({init(_, type) { if (type === 'SCRYPTREQUEST') started.resolve(); }});
  const req = request({host:'127.0.0.1', port, method:'POST', path:session, headers:{Host:new URL(origin).host,
    Origin:origin, 'Content-Type':'application/x-www-form-urlencoded'}});
  req.on('error', err => { if (err.code !== 'ECONNRESET') started.reject(err); });
  hook.enable();
  try {
    req.end('action=signup&' + fields);
    await started.promise;
  } finally { hook.disable(); req.destroy(); }
  await server.drain();
  const next = await privateApp(t, config);
  const login = await next.send('POST', session, {Origin:next.origin, 'Content-Type':'application/x-www-form-urlencoded'}, 'action=login&' + fields);
  assert.equal(login.status, 303);
});

test('signup at session capacity leaves the username available', async t => {
  const {keys} = credentials(t);
  const {send, origin} = await privateApp(t, {keys: undefined, accounts: keys + '.sqlite', maxSessions: 1});
  const headers = {Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded'};
  const signup = username => send('POST', session, headers, `action=signup&username=${username}&password=fresh+test+words`);
  const first = await signup('first');
  assert.equal(first.status, 303);
  assert.equal((await signup('second')).status, 503);
  assert.equal((await send('DELETE', session, {Origin: origin, Cookie: first.id})).status, 204);
  assert.equal((await signup('second')).status, 303);
});

test('a replacement account store cannot claim a private draft under a reused username', async t => {
  const {keys} = credentials(t);
  const database = keys + '.journal';
  const login = async (t, store, action) => {
    const {send, origin} = await privateApp(t, {args:['worker','examples/fieldnotes'], keys:undefined, accounts:keys + store, database});
    const result = await send('POST', session, {Origin:origin, 'Content-Type':'application/x-www-form-urlencoded'},
      `action=${action}&username=alice&password=private+field+notes`);
    assert.equal(result.status, 303);
    return (method, path, value) => send(method, path, {Origin:origin, Cookie:result.id, 'Content-Type':'application/json'}, JSON.stringify(value));
  };
  let path;
  await t.test('original writer saves', async t => {
    const call = await login(t, '.original', 'signup');
    const result = await call('POST', '/api/posts', {title:'Original', body:'Private text'});
    assert.equal(result.status, 201);
    path = '/api/posts/' + JSON.parse(result.text).id;
  });
  await t.test('a fresh account with the same name has no access', async t => {
    const call = await login(t, '.other', 'signup');
    assert.equal((await call('GET', path)).status, 404);
    assert.deepEqual(JSON.parse((await call('GET', '/api/drafts')).text).posts, []);
    assert.equal((await call('POST', path + '/publish', {revision:1})).status, 404);
  });
  const call = await login(t, '.original', 'login');
  assert.equal(JSON.parse((await call('GET', path)).text).body, 'Private text');
});

test('local signup cannot claim another proxy principal or mix credential sources', async t => {
  const {keys} = credentials(t);
  const accounts = keys + '.sqlite';
  assert.throws(() => createServer({command: 'hum', keys, accounts}), /credential source/);
  const proxy = {origin: 'https://field.test', secret: randomBytes(32).toString('hex')};
  const {send} = await privateApp(t, {keys: undefined, accounts, proxy});
  const headers = {'Content-Type': 'application/x-www-form-urlencoded', Origin: proxy.origin,
    'X-Hum-Proxy': proxy.secret, 'X-Hum-User': 'bob'};
  const signup = 'action=signup&username=alice&password=my+new+password';
  assert.equal((await send('POST', session, headers, signup)).status, 401);
  const own = await send('POST', session, {...headers, 'X-Hum-User': 'alice'}, signup);
  assert.equal(own.status, 303);
  assert.match(own.cookie, /; Secure/);
});

test('combined browser authentication must be explicitly configured and cannot fall back to a single source', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-combined-config-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const identity = join(dir, 'identity.json'), accounts = join(dir, 'accounts.sqlite');
  writeFileSync(identity, JSON.stringify({issuer:'https://id.example', jwksUri:'https://id.example/keys',
    audience:'hum-api', accounts:[{subject:'a', user:'alex', roles:[]}]}));
  const open = options => createServer({command:process.execPath, ...options});
  for (const options of [{}, {accounts}, {identity}, {accounts, identity, keys:identity}, {accounts, identity, redis:'redis://127.0.0.1', redisNamespace:'test'}])
    assert.throws(() => open({...options, authMode:'local-oidc'}));
  assert.throws(() => open({accounts, identity}), /credential source/);
  assert.throws(() => open({accounts, identity, authMode:'local-oidc'}), /browser/);
  for (const authMode of ['', 'local', 'LOCAL-OIDC']) assert.throws(() => open({authMode}), /HUM_AUTH_MODE/);
});

test('a development stylesheet reload never discloses a credential through a replaced path', async t => {
  const {keys} = credentials(t), css = keys + '.css';
  writeFileSync(css, 'body { color: green; }');
  const {send} = await privateApp(t, {keys, css});
  const read = () => send('GET', '/app.css');
  assert.equal((await read()).text, 'body { color: green; }');
  for (const alias of [linkSync, symlinkSync]) {
    rmSync(css); alias(keys, css);
    const blocked = await read();
    assert.equal(blocked.status, 503);
    assert.doesNotMatch(blocked.text, /alice|bob/);
    rmSync(css); writeFileSync(css, 'body { color: black; }');
    assert.equal((await read()).text, 'body { color: black; }');
  }
});

test('private account files, SQLite sidecars and aliased provider mappings cannot be published as assets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-private-assets-')); t.after(() => rmSync(dir, {recursive:true, force:true}));
  const assets = join(dir, 'assets'); mkdirSync(assets);
  const accounts = join(dir, 'accounts.sqlite'), identity = join(dir, 'identity.json');
  writeFileSync(identity, JSON.stringify({issuer:'https://id.example', jwksUri:'https://id.example/keys',
    oauth:{clientId:'hum', authorizationEndpoint:'https://id.example/login', tokenEndpoint:'https://id.example/token'},
    accounts:[{subject:'subscriber', user:'alex', roles:[]}]}));
  const options = {identity, accounts, authMode:'local-oidc', command:process.execPath};
  const probe = async args => {
    const server = createServer({...options, args:['-e', "process.stdout.write('http\\t1\\n');process.stdin.resume()"], ...args});
    try { return await server.probe(); } finally { await server.drain(); }
  };
  const alias = join(assets, 'public.json'); linkSync(identity, alias);
  await assert.rejects(probe({staticDir:assets}), /credential/);
  assert.equal(statSync(accounts, {throwIfNoEntry:false}), undefined, 'reject unsafe assets before opening or migrating accounts');
  rmSync(alias);
  await assert.rejects(probe({accounts:join(assets, 'users.sqlite'), staticDir:assets}), /account|credential/i);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const path = accounts + suffix;
    writeFileSync(path, 'private sidecar'); linkSync(path, alias);
    assert.throws(() => createFiles({accounts, css:alias}), /credential/);
    assert.throws(() => createFiles({accounts, staticDir:assets}), /credential/);
    rmSync(alias); rmSync(path);
  }
  await assert.rejects(probe({args:['-e', "console.log('ok\\t0\\tPage');process.stdin.on('data', () => console.log('stale\\t0\\tPage'))"]}), /HTTP router/);
});

function mailFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-outgoing-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const mailDir = join(dir, 'mail'), accounts = join(dir, 'accounts.sqlite');
  mkdirSync(mailDir, {mode:0o700});
  const start = async (t, options = {}) => {
    const service = await privateApp(t, {accounts, mailDir, keys:undefined, command:process.execPath,
      args:['-e', `process.stdout.write('http\\t1\\n');require('node:readline').createInterface({input:process.stdin}).on('line', () => console.log(JSON.stringify({status:200, kind:'text', title:'', body:'Welcome', location:'', allow:''})))`], ...options});
    const post = (fields, headers = {}) => service.send('POST', session, {Accept:'text/html', Origin:service.origin,
      'Content-Type':'application/x-www-form-urlencoded', ...headers}, new URLSearchParams(fields).toString());
    return {...service, post};
  };
  const letters = () => readdirSync(mailDir).filter(file => file.endsWith('.eml'));
  async function receive(to) {
    const watcher = watch(mailDir), signal = AbortSignal.timeout(2500);
    let names;
    try { while (!(names = letters()).length) await once(watcher, 'change', {signal}); }
    finally { watcher.close(); }
    assert.equal(names.length, 1);
    const path = join(mailDir, names[0]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const mail = readFileSync(path, 'utf8'); rmSync(path);
    assert.ok(mail.includes(`To: ${to}\r\n`));
    const code = /\r\nCode: ([\w-]{43})\r\n/.exec(mail)?.[1]; assert.ok(code);
    assert.ok(!readFileSync(accounts).includes(code));
    return code;
  }
  return {accounts, mailDir, start, letters, receive};
}

const username = 'writer', email = 'Reader+notes@example.test', oldPassword = 'the first manuscript', newPassword = 'a different manuscript';

test('mail signup cannot activate a password chosen before mailbox proof; verification is single-use', async t => {
  const {start, receive} = mailFixture(t), {post, send, logs} = await start(t);
  const page = await send('GET', session + '?signup', {Accept:'text/html'});
  assert.match(page.text, /type="email"/); assert.doesNotMatch(page.text, /type="password"/);
  assert.equal((await post({action:'signup', username, email, password:oldPassword})).status, 422);
  assert.equal((await post({action:'signup', username, email:'a@example.test\r\nBcc:b@example.test'})).status, 422);
  const sent = await post({action:'signup', username, email});
  assert.equal(sent.status, 202); assert.ok(!sent.cookie);
  const code = await receive(email);
  assert.ok(!sent.text.includes(code));
  const confirm = {action:'verify', username, code, password:newPassword};
  assert.equal((await post({...confirm, action:'reset'})).status, 401);
  assert.equal((await post({...confirm, username:'someone'})).status, 401);
  assert.equal((await post(confirm, {Origin:'https://other.example'})).status, 403);
  const parallel = await Promise.all([post(confirm), post(confirm)]);
  assert.deepEqual(parallel.map(r => r.status).sort(), [303, 401]);
  assert.equal((await post({action:'login', username, password:oldPassword})).status, 401);
  assert.equal((await post({action:'login', username, password:newPassword})).status, 303);
  assert.ok(!JSON.stringify(logs).includes(code));
});

test('reset requests do not disclose membership; reset revokes existing and racing password sessions', async t => {
  const {start, receive, letters} = mailFixture(t), {post, send} = await start(t);
  assert.equal((await post({action:'signup', username, email})).status, 202);
  const first = await post({action:'verify', username, password:oldPassword, code:await receive(email)});
  assert.equal(first.status, 303);
  const login = password => post({action:'login', username, password});
  const second = await login(oldPassword); assert.equal(second.status, 303);
  const unknown = await post({action:'recover', username:'nobody'});
  assert.equal(unknown.status, 202); assert.deepEqual(letters(), []);
  const known = await post({action:'recover', username});
  assert.equal(known.status, unknown.status); assert.equal(known.text, unknown.text); assert.ok(!known.cookie);
  const code = await receive(email);
  const fields = {action:'reset', username, password:newPassword, code};
  const [reset, racing] = await Promise.all([post(fields), login(oldPassword)]);
  assert.equal(reset.status, 200); assert.ok(!reset.cookie);
  assert.ok([401,303].includes(racing.status));
  for (const id of [first.id, second.id, racing.id].filter(Boolean))
    assert.equal((await send('GET', session, {Cookie:id})).status, 401);
  assert.equal((await post(fields)).status, 401);
  assert.equal((await login(oldPassword)).status, 401);
  assert.equal((await login(newPassword)).status, 303);
});

test('legacy accounts keep their password and must prove a mailbox while signed in before recovery', async t => {
  const {start, receive, letters, accounts} = mailFixture(t);
  // A real alpha.9 ledger and credential, not a fresh account in the new schema.
  const {openSql} = await import('../host/sql.mjs');
  const legacy = [{id:'scrypt-65536-8-2', sql:'CREATE TABLE accounts(username TEXT PRIMARY KEY, subject TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, digest TEXT NOT NULL) STRICT'}];
  const db = openSql(accounts, legacy);
  try {
    const salt = randomBytes(16), hash = scryptSync(oldPassword, salt, 32, {N:65536,r:8,p:2,maxmem:96*1024*1024});
    db.begin(false);
    db.request(JSON.stringify(['execute','INSERT INTO accounts VALUES (?,?,?,?)',[username, randomBytes(16).toString('hex'), salt.toString('hex'), hash.toString('hex')]]));
    assert.equal(db.finish(true), true);
  } finally { db.close(); }
  const {openAccounts} = await import('../host/accounts.mjs');
  await assert.rejects(openAccounts(accounts, {mailDir: accounts + '.missing'}), /HUM_MAIL_DIR/);
  // Failed preflight must leave this database usable by the previous host.
  openSql(accounts, legacy).close();
  const {post} = await start(t);
  assert.equal((await post({action:'recover', username})).status, 202); assert.deepEqual(letters(), []);
  assert.equal((await post({action:'enroll', email})).status, 401);
  const login = await post({action:'login', username, password:oldPassword}); assert.equal(login.status, 303);
  const headers = {Cookie:login.id};
  assert.equal((await post({action:'enroll', email}, headers)).status, 202);
  const code = await receive(email), confirm = {action:'confirm', code, password:oldPassword};
  assert.equal((await post(confirm)).status, 401);
  assert.equal((await post({...confirm, password:newPassword}, headers)).status, 401);
  const verified = await post(confirm, headers);
  assert.equal(verified.status, 200); assert.match(verified.text, /Sign out/);
  assert.equal((await post(confirm, headers)).status, 401);
  assert.equal((await post({action:'recover', username})).status, 202); await receive(email);
});

test('expired and superseded mail codes cannot complete a registration or password change', async t => {
  const {start, receive} = mailFixture(t), {post} = await start(t);
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const signup = () => post({action:'signup', username, email});
  await signup(); const old = await receive(email);
  now += 61000; await signup(); const fresh = await receive(email);
  const verify = code => post({action:'verify', username, code, password:oldPassword});
  assert.equal((await verify(old)).status, 401);
  assert.equal((await verify(fresh)).status, 303);
  await post({action:'recover', username}); const reset = await receive(email);
  now += 15 * 60_000;
  assert.equal((await post({action:'reset', username, code:reset, password:newPassword})).status, 401);
  assert.equal((await post({action:'login', username, password:oldPassword})).status, 303);
  await post({action:'recover', username}); const code = await receive(email);
  const first = 'winning candidate one', second = 'winning candidate two';
  const submit = password => post({action:'reset', username, code, password});
  const results = await Promise.all([submit(first), submit(second)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200,401]);
  const password = results[0].status === 200 ? first : second;
  assert.equal((await post({action:'login', username, password})).status, 303);
});

test('local verification and recovery forms work in a browser without scripts', {skip:!process.env.HUM_BROWSER}, async t => {
  const {start, receive} = mailFixture(t), {origin} = await start(t);
  const {chromium} = await import('playwright');
  const browser = await chromium.launch({channel:process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled:false});
  page.setDefaultTimeout(5000);
  await page.goto(origin + session);
  await page.getByRole('link', {name:'Create an account'}).click();
  await page.getByLabel('Username', {exact:true}).fill(username);
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', {name:'Send email code'}).click();
  await page.getByLabel('Username', {exact:true}).fill(username);
  await page.getByLabel('Code from your email').fill(await receive(email));
  await page.getByLabel('New password', {exact:true}).fill(oldPassword);
  await page.getByRole('button', {name:'Verify email and create account'}).click();
  await page.goto(origin + session);
  await page.getByText('Recovery email verified.').waitFor();
  await page.getByRole('button', {name:'Sign out'}).click();
  await page.getByRole('link', {name:'Forgot password'}).click();
  await page.getByLabel('Username', {exact:true}).fill(username);
  await page.getByRole('button', {name:'Send email code'}).click();
  await page.getByLabel('Username', {exact:true}).fill(username);
  await page.getByLabel('Code from your email').fill(await receive(email));
  await page.getByLabel('New password', {exact:true}).fill(newPassword);
  await page.getByRole('button', {name:'Reset password'}).click();
  await page.getByText('Password changed. Sign in with your new password.').waitFor();
});

test('a mail spool must be private, dedicated and paired with local accounts', async t => {
  const {accounts, mailDir} = mailFixture(t);
  assert.throws(() => createServer({command:'hum', mailDir}), /mail|MAIL/);
  const refuse = async options => {
    const server = createServer({command:process.execPath, args:['-e', "process.stdout.write('http\\t1\\n');process.stdin.resume()"], accounts, mailDir, ...options});
    t.after(() => server.drain()); await assert.rejects(server.probe(), /mail|MAIL/);
  };
  chmodSync(mailDir, 0o755); await refuse({}); chmodSync(mailDir, 0o700);
  const link = mailDir + '-link'; symlinkSync(mailDir, link); await refuse({mailDir:link});
  await refuse({staticDir:join(accounts, '..')});
  await refuse({uploadDir:mailDir});
  await refuse({accounts: join(mailDir, 'nested', 'accounts.sqlite')});
  assert.deepEqual(readdirSync(mailDir), []);
  assert.throws(() => statSync(accounts), {code:'ENOENT'});
});

test('identity preflight fails safely in a standalone installation without its optional adapters', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-bare-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // Resolve the real host modules from this installation, not the checkout's node_modules.
  for (const part of ['host', 'web']) symlinkSync(resolve(part), join(dir, part), 'dir');
  const path = join(dir, 'PRIVATE-FILE');
  const check = () => spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', 'host/identity.mjs', 'check', path],
    {cwd: dir, encoding: 'utf8'});
  const verify = (result, message) => {
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.match(result.stderr, message); assert.doesNotMatch(result.stderr, /PRIVATE|at file:/);
  };
  verify(check(), /read.*file/i);
  writeFileSync(path, '{"PRIVATE-INVALID":');
  verify(check(), /JSON/);
  writeFileSync(path, JSON.stringify({issuer:'https://one.invalid', jwksUri:'https://one.invalid/keys',
    audience:'PRIVATE-API', accounts:[{subject:'PRIVATE-SUB', user:'PRIVATE-USER', roles:[]}]}));
  verify(check(), /hum add identity/);
});

test('malformed or missing access key configuration never starts an anonymous server', t => {
  const {keys} = credentials(t);
  const create = path => createServer({command: 'hum', keys: path});
  assert.throws(() => create(keys + '.missing'));
  for (const contents of ['', 'alice secret\n', `a ${'1'.repeat(64)}\nb ${'1'.repeat(64)}\n`,
    ...['admin,admin', 'role,', 'root admin', '', 'a'.repeat(49)].map(roles => `alice ${'1'.repeat(64)} ${roles}\n`)]) {
    writeFileSync(keys, contents);
    assert.throws(() => create(keys));
  }
});
