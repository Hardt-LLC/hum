import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer as httpServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { calculatePKCECodeChallenge } from 'oauth4webapi';
import { createServer } from '../host/server.mjs';
import { createIdentity } from '../host/identity.mjs';
import { serve } from './serve.mjs';

const session = '/_hum/session', callback = '/_hum/callback';
const user = 'alex', subject = 'issuer-account-09', audience = 'urn:hum:tasks', clientId = 'hum-browser';
const epoch = () => Math.floor(Date.now() / 1000);
const bearer = token => ({Authorization: `Bearer ${token}`});
const form = {'Content-Type': 'application/x-www-form-urlencoded'};
const navigation = {'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document'};

// RFC 6749 §2.3.1 form-encodes each credential before Basic authentication.
function authenticatesClient(header, secret) {
  if (!header?.startsWith('Basic ')) return false;
  const parts = Buffer.from(header.slice(6), 'base64').toString().split(':');
  const decode = value => decodeURIComponent(value.replaceAll('+', ' '));
  return parts.length === 2 && decode(parts[0]) === clientId && decode(parts[1]) === secret;
}

// A private test issuer with a real JWKS, code store, PKCE exchange and signed tokens.
async function issuer(t, expectedScope = 'openid') {
  const {privateKey, publicKey} = await generateKeyPair('ES256');
  const other = (await generateKeyPair('ES256')).privateKey;
  const key = {...await exportJWK(publicKey), kid: 'current', use: 'sig', alg: 'ES256'};
  const grants = new Map();
  let url, next = {};
  const sign = (payload, typ, signingKey = privateKey) => new SignJWT(payload)
    .setProtectedHeader({alg: 'ES256', kid: 'current', typ}).sign(signingKey);
  const server = httpServer(async (req, res) => {
    const path = new URL(req.url, url);
    const json = (code, value) => res.writeHead(code, {'Content-Type': 'application/json'}).end(JSON.stringify(value));
    if (path.pathname === '/keys') return json(200, {keys: [key]});
    if (path.searchParams.get('tenant') !== 'hum') return json(400, {error: 'invalid_tenant'});
    if (path.pathname === '/authorize') {
      const p = path.searchParams;
      if (p.get('client_id') !== clientId || p.get('response_type') !== 'code' || p.get('scope') !== expectedScope ||
          p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge') || !p.get('nonce') || !p.get('state'))
        return json(400, {error: 'invalid_request'});
      const code = randomBytes(24).toString('hex'), dest = new URL(p.get('redirect_uri'));
      grants.set(code, {p, options: next}); next = {};
      dest.search = new URLSearchParams({code, state: p.get('state'), iss: url});
      return res.writeHead(302, {Location: dest.href}).end();
    }
    if (path.pathname !== '/token' || req.method !== 'POST') return json(404, {});
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = new URLSearchParams(text), code = body.get('code'), grant = grants.get(code);
    grants.delete(code);
    const requiredSecret = grant?.options.secret;
    const authenticated = requiredSecret === undefined ? body.get('client_id') === clientId && !req.headers.authorization
      : authenticatesClient(req.headers.authorization, requiredSecret);
    if (!grant || body.get('grant_type') !== 'authorization_code' || !authenticated ||
        body.get('redirect_uri') !== grant.p.get('redirect_uri') || !body.get('code_verifier') ||
        await calculatePKCECodeChallenge(body.get('code_verifier')) !== grant.p.get('code_challenge'))
      return json(400, {error: 'invalid_grant'});
    const {claims, wrongKey, exchange} = grant.options;
    if (exchange) await exchange();
    const id = await sign({iss: url, aud: clientId, sub: subject, exp: epoch() + 300, iat: epoch(),
      nonce: grant.p.get('nonce'), roles: ['admin'], ...claims}, 'JWT', wrongKey ? other : privateKey);
    return json(200, {id_token: id, access_token: 'opaque-provider-access', token_type: 'Bearer'});
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  url = `http://127.0.0.1:${server.address().port}`;
  return {
    config: {issuer: url, jwksUri: url + '/keys', allowLoopbackHttp: true, algorithm: 'ES256', audience,
      oauth: {authorizationEndpoint: url + '/authorize?tenant=hum', tokenEndpoint: url + '/token?tenant=hum', clientId},
      accounts: [{subject, user, roles: ['editor']}, {subject: 'subject-b', user: 'bob', roles: []}]},
    issue: (claims = {}, typ = 'at+jwt', wrongKey = false) => sign({iss: url, sub: subject, aud: audience,
      exp: epoch() + 300, iat: epoch(), roles: ['admin'], ...claims}, typ, wrongKey ? other : privateKey),
    respondWith: options => { next = options; },
  };
}

function file(t, config) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-identity-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  const path = join(dir, 'identity.json');
  writeFileSync(path, JSON.stringify(config));
  return path;
}

async function app(t, {config}, options = {}) {
  const logs = [];
  const server = createServer({identity: file(t, config), command: process.execPath, log: entry => logs.push(entry),
    args: ['-e', `process.stdout.write('http\\t1\\tsession\\ttrace\\troles\\n');
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const fields = line.split('\\t'), roles = fields.slice(5).find(field => field.startsWith('roles='));
        console.log(JSON.stringify({status:200, kind:'json', title:'', allow:'', location:'',
          body:JSON.stringify({user:fields[2], session:fields.slice(5).includes('session'), roles:roles?.slice(6).split(',') ?? []})}));
      });`], ...options});
  t.after(() => server.drain());
  await server.probe(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port, origin = options.proxy?.origin ?? `http://hum-${port}.localhost:${port}`;
  const send = async (method, path, headers = {}, body = '') => {
    const req = request({host: '127.0.0.1', port, path, method, headers: {Host: new URL(origin).host, ...headers}});
    const pending = once(req, 'response'); req.end(body);
    const [res] = await pending;
    let text = '';
    for await (const chunk of res) text += chunk;
    return {status: res.statusCode, text, location: res.headers.location, cookies: res.headers['set-cookie'] ?? []};
  };
  return {send, origin, logs};
}

async function begin({send, origin}, headers = {}, selection = 'login=1') {
  const start = await send('POST', session, {...form, Origin: origin, ...headers}, selection);
  assert.equal(start.status, 200);
  const binding = start.cookies.find(c => c.includes('SameSite=Lax'));
  assert.match(binding, /HttpOnly/);
  const link = start.text.match(/<a rel="noreferrer" href="([^"]+)">/)[1].replaceAll('&amp;', '&');
  const authorized = await fetch(link, {redirect: 'manual'});
  assert.equal(authorized.status, 302);
  const result = new URL(authorized.headers.get('location'));
  assert.equal(result.origin, origin); assert.equal(result.pathname, callback);
  return {path: result.pathname + result.search, binding: binding.split(';')[0]};
}

const sessionCookie = response => response.cookies.find(c => c.includes('SameSite=Strict'))?.split(';')[0];

test('only issuer-verified API tokens convey operator-mapped roles to a worker', async t => {
  const idp = await issuer(t), {send} = await app(t, idp);
  const token = await idp.issue();
  const success = await send('GET', '/', {...bearer(token), 'X-Hum-User': 'root', 'X-Hum-Roles': 'admin'});
  assert.equal(success.status, 200);
  assert.deepEqual(JSON.parse(success.text), {user, session: false, roles: ['editor']});
  for (const claims of [{iss: 'https://other.test'}, {aud: clientId}, {sub: 'unmapped'}, {exp: epoch() - 1},
    {exp: undefined}, {nbf: epoch() + 600}, {cnf: {jkt: 'sender-bound'}}])
    assert.equal((await send('GET', '/', bearer(await idp.issue(claims)))).status, 401);
  for (const invalid of [await idp.issue({}, 'JWT'), await idp.issue({}, 'at+jwt', true), 'not-a-token'])
    assert.equal((await send('GET', '/', bearer(invalid))).status, 401);
  assert.equal((await send('GET', '/', {Authorization: [`Bearer ${token}`, `Bearer ${token}`]})).status, 401);
});

test('OIDC requires both the initiating browser and single-use state, then logout revokes the local session', async t => {
  const idp = await issuer(t), service = await app(t, idp), {send, origin, logs} = service;
  assert.equal((await send('POST', session, form, 'login=1')).status, 403);
  const page = await send('GET', session, {Accept: 'text/html'});
  assert.equal(page.status, 200); assert.match(page.text, /Sign in with identity provider/);
  const flow = await begin(service), other = await begin(service);
  for (const headers of [{}, {Cookie: other.binding}])
    assert.equal((await send('GET', flow.path, {...navigation, ...headers})).status, 401);
  assert.equal((await send('GET', flow.path.replace('state=', 'state=wrong'), {Cookie: flow.binding})).status, 401);
  assert.equal((await send('GET', '/', navigation)).status, 403);
  assert.equal((await send('GET', flow.path + '&state=duplicate', {Cookie: flow.binding})).status, 401);
  const finish = await send('GET', flow.path, {...navigation, Cookie: flow.binding});
  assert.equal(finish.status, 200);
  const cookie = sessionCookie(finish); assert.ok(cookie);
  assert.equal((await send('GET', flow.path, {Cookie: flow.binding})).status, 401);
  const inside = await send('GET', '/', {Cookie: cookie});
  assert.deepEqual(JSON.parse(inside.text), {user, session: true, roles: ['editor']});
  assert.equal((await send('GET', '/', {...bearer(await idp.issue()), Cookie: cookie})).status, 401);
  const replacement = await begin(service, {Cookie: cookie});
  assert.equal((await send('DELETE', session, {Origin: origin, Cookie: `${cookie}; ${replacement.binding}`})).status, 204);
  assert.equal((await send('GET', replacement.path, {Cookie: replacement.binding})).status, 401);
  assert.equal((await send('GET', '/', {Cookie: cookie})).status, 401);
  for (const secret of [flow.binding, cookie, new URL(flow.path, origin).searchParams.get('code'), 'opaque-provider-access'])
    assert.ok(!(finish.text + JSON.stringify(logs)).includes(secret));
});

test('combined sign-in keeps a local mailbox, recovery, ownership and roles separate from the same provider name', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-combined-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const mailDir = join(dir, 'outgoing'); mkdirSync(mailDir, {mode:0o700});
  const idp = await issuer(t), proxy = {origin:'https://board.test', secret:randomBytes(32).toString('hex')};
  idp.config.oauth.redirectUri = proxy.origin + callback;
  const service = await app(t, {config:{providers:{staff:idp.config}}}, {accounts:join(dir, 'accounts.sqlite'), mailDir,
    authMode:'local-oidc', proxy, maxPerUser:1});
  const transport = {'X-Hum-Proxy':proxy.secret, 'X-Hum-User':user};
  const send = (method, path, headers = {}, body) => service.send(method, path, {...transport, ...headers}, body);
  const html = {Accept:'text/html'}, post = (fields, headers = {}) => send('POST', session,
    {...html, ...form, Origin:proxy.origin, ...headers}, new URLSearchParams(fields).toString());
  const email = 'reader@example.test', password = 'a private local password', replacement = 'another local password';
  const receive = async () => {
    const watcher = watch(mailDir), signal = AbortSignal.timeout(3000);
    let name;
    try { while (!(name = readdirSync(mailDir).find(name => name.endsWith('.eml')))) await once(watcher, 'change', {signal}); }
    finally { watcher.close(); }
    const path = join(mailDir, name), letter = readFileSync(path, 'utf8'); rmSync(path);
    assert.ok(letter.includes(`To: ${email}\r\n`));
    return /\r\nCode: ([\w-]{43})\r\n/.exec(letter)[1];
  };
  const get = async cookie => {
    const response = await send('GET', '/', {Cookie:cookie}); assert.equal(response.status, 200);
    return JSON.parse(response.text);
  };
  const home = await send('GET', session, html);
  for (const text of ['Username', 'Create an account', 'Forgot password', 'Sign in with staff']) assert.ok(home.text.includes(text));
  const start = () => begin(service, transport, 'provider=staff');
  idp.respondWith({claims:{email, email_verified:true, preferred_username:user}});
  const flow = await start();
  assert.equal((await send('GET', flow.path, {...navigation, Cookie:flow.binding, 'X-Hum-User':'other'})).status, 401);
  const finish = await send('GET', flow.path, {...navigation, Cookie:flow.binding});
  assert.equal(finish.status, 200);
  const federated = sessionCookie(finish), provider = await get(federated);
  assert.deepEqual(provider.roles, ['editor']); assert.ok(provider.session);
  assert.equal((await send('GET', '/', {Cookie:federated, 'X-Hum-User':'other'})).status, 401);
  assert.doesNotMatch((await send('GET', session + '?enroll', {...html, Cookie:federated})).text, /name="email"|Recovery email verified/);
  assert.equal((await post({action:'enroll', email}, {Cookie:federated})).status, 401);
  const signup = {action:'signup', username:user, email};
  assert.equal((await post(signup, {Origin:'https://elsewhere.test'})).status, 403);
  assert.equal((await post({...signup, provider:'staff'})).status, 422);
  const sent = await post(signup); assert.equal(sent.status, 202);
  const code = await receive(), entered = Promise.withResolvers(), resume = Promise.withResolvers();
  idp.respondWith({exchange:() => { entered.resolve(); return resume.promise; }});
  const pending = await start();
  const returning = send('GET', pending.path, {...navigation, Cookie:pending.binding});
  let local;
  try {
    await Promise.race([entered.promise, returning.then(() => assert.fail('Expected a token exchange'))]);
    const verify = await post({action:'verify', username:user, code, password}, {Cookie:pending.binding});
    assert.equal(verify.status, 303); local = sessionCookie(verify);
  } finally { resume.resolve(); }
  assert.equal((await returning).status, 401);
  const owner = await get(local);
  assert.notEqual(provider.user, owner.user); assert.deepEqual(owner.roles, []); assert.ok(owner.session);
  assert.equal((await send('GET', pending.path, {...navigation, Cookie:pending.binding})).status, 401);
  assert.equal((await post({provider:'staff'}, {Cookie:local})).status, 401);
  const jwt = bearer(await idp.issue({email}));
  assert.equal((await send('GET', '/', {...jwt, Cookie:local})).status, 401);
  assert.equal((await send('POST', session, {Origin:proxy.origin, ...jwt, Cookie:local})).status, 401);
  assert.equal((await post({action:'login', username:user, password}, jwt)).status, 400);
  const tokenOwner = JSON.parse((await send('GET', '/', jwt)).text);
  assert.deepEqual(tokenOwner, {...provider, session:false});
  assert.equal((await post({action:'recover', username:user})).status, 202);
  const reset = await post({action:'reset', username:user, code:await receive(), password:replacement});
  assert.equal(reset.status, 200);
  assert.equal((await send('GET', '/', {Cookie:local})).status, 401);
  assert.deepEqual(await get(federated), provider);
  assert.equal((await post({action:'login', username:user, password})).status, 401);
  // A local form submitted with the same binding must not mint a second
  // session after the browser's provider callback won the race.
  const stale = await post({action:'login', username:user, password:replacement}, {Cookie:flow.binding});
  assert.equal(stale.status, 401);
  assert.equal(sessionCookie(stale), undefined);
  assert.ok(stale.cookies.some(value => value.includes('hum-login=;') && value.includes('Max-Age=0')));
  const login = await post({action:'login', username:user, password:replacement});
  assert.equal(login.status, 303); assert.deepEqual(await get(sessionCookie(login)), owner);
  assert.equal((await post({logout:'1'}, {Cookie:federated})).status, 303);
  assert.equal((await send('GET', '/', {Cookie:federated})).status, 401);
  assert.deepEqual(await get(sessionCookie(login)), owner);
  const tokenSession = await send('POST', session, {Origin:proxy.origin, ...jwt});
  assert.equal(tokenSession.status, 204);
  assert.deepEqual(await get(sessionCookie(tokenSession)), provider);
  for (const [cookie, principal, method] of [[sessionCookie(login), owner, 'local'], [sessionCookie(tokenSession), provider, 'oidc']]) {
    const info = await send('GET', session, {Cookie:cookie});
    assert.deepEqual(JSON.parse(info.text), {user:principal.user, username:user, method, roles:principal.roles});
  }
  const afterUpstreamExpiry = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => afterUpstreamExpiry);
  assert.equal((await send('GET', '/', {Cookie:sessionCookie(tokenSession)})).status, 401);
  assert.deepEqual(await get(sessionCookie(login)), owner);
  for (const secret of [code, password, replacement, email]) assert.ok(!JSON.stringify(service.logs).includes(secret));
});

test('combined login tabs share one completion, not one failed attempt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-login-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const idp = await issuer(t), service = await app(t, idp, {authMode:'local-oidc', accounts:join(dir, 'accounts.sqlite')});
  const {send, origin} = service;
  const password = 'example password for alex';
  const post = (action, cookie) => send('POST', session, {...form, Origin:origin, Cookie:cookie},
    new URLSearchParams({action, username:user, password}).toString());
  const loginPage = async () => {
    const page = await send('GET', session, {Accept:'text/html'});
    assert.equal(page.status, 200);
    return page.cookies.find(value => value.includes('SameSite=Lax')).split(';')[0];
  };
  const finish = flow => send('GET', flow.path, {...navigation, Cookie:flow.binding});

  // The local tab took its cookie snapshot before the other tab started OIDC.
  const initial = await loginPage();
  const inFlight = await begin(service, {Cookie:initial});
  const created = await post('signup', initial);
  assert.equal(created.status, 303);
  const lost = await finish(inFlight);
  assert.equal(lost.status, 401);
  assert.equal(sessionCookie(lost), undefined);
  assert.equal((await send('DELETE', session, {Origin:origin, Cookie:sessionCookie(created)})).status, 204);

  const retry = await loginPage();
  const replaced = await begin(service, {Cookie:retry});
  const active = await begin(service, {Cookie:replaced.binding});
  const oldCallback = await finish({...replaced, binding:active.binding});
  assert.equal(oldCallback.status, 401);
  assert.equal(oldCallback.cookies.length, 0);
  const conflict = await post('signup', active.binding);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.cookies.length, 0);
  const completed = await finish(active);
  assert.equal(completed.status, 200);
  assert.equal((await post('login', retry)).status, 401);
  assert.equal((await send('DELETE', session, {Origin:origin, Cookie:sessionCookie(completed)})).status, 204);

  const declined = await begin(service, {Cookie:await loginPage()});
  const url = new URL(declined.path, origin);
  url.searchParams.delete('code'); url.searchParams.set('error', 'access_denied');
  const failed = await finish({...declined, path:url.pathname + url.search});
  assert.equal(failed.status, 401);
  assert.ok(failed.cookies.some(c => c.startsWith('hum-login=;') && c.includes('Max-Age=0')));
  assert.equal((await post('login', await loginPage())).status, 303);
});

test('combined provider ownership follows the issuer and subject, not mutable names or the configured button', async t => {
  const first = await issuer(t), second = await issuer(t);
  const dir = mkdtempSync(join(tmpdir(), 'hum-subjects-')); t.after(() => rmSync(dir, {recursive:true, force:true}));
  const owner = async (idp, name, label, subject) => {
    const config = {...idp.config, accounts:[{user:name, subject, roles:[]}]};
    const {send} = await app(t, {config:{providers:{[label]:config}}}, {authMode:'local-oidc', accounts:join(dir, `${label}.sqlite`)});
    const response = await send('GET', '/', bearer(await idp.issue({sub:subject})));
    assert.equal(response.status, 200); return JSON.parse(response.text).user;
  };
  const original = await owner(first, 'alex', 'staff', subject);
  assert.equal(await owner(first, 'renamed', 'work', subject), original);
  assert.notEqual(await owner(second, 'alex', 'other', subject), original);
  assert.notEqual(await owner(first, 'alex', 'replacement', 'new-subject'), original);
});

test('gateway staff publication needs a live cookie and both mapped roles; a reader can only subscribe', async t => {
  const idp = await issuer(t);
  idp.config.accounts[0].roles = ['editor', 'publisher'];
  idp.config.accounts[1].roles = ['reader'];
  const {send, origin} = await app(t, idp, {command: fileURLToPath(new URL('../hum', import.meta.url)), args: ['worker', 'examples/gateway']});
  const path = '/staff/events', writer = bearer(await idp.issue()), reader = bearer(await idp.issue({sub:'subject-b', roles:['editor', 'publisher']}));
  const write = headers => send('POST', path, {Origin:origin, 'Content-Type':'text/plain', ...headers}, 'notice');
  assert.equal((await send('HEAD', path, reader)).status, 200);
  assert.equal((await write(writer)).status, 403);
  const cookieFor = async credentials => {
    const login = await send('POST', session, {Origin:origin, ...credentials});
    assert.equal(login.status, 204);
    return {Cookie:sessionCookie(login)};
  };
  assert.equal((await write(await cookieFor(reader))).status, 403);
  const cookie = await cookieFor(writer);
  assert.equal((await write(cookie)).status, 204);
  assert.equal((await send('DELETE', session, {Origin:origin, ...cookie})).status, 204);
  assert.equal((await write(cookie)).status, 401);
});

test('a mapped moderator can remove an anonymous handoff through compiled Rattle routes', async t => {
  const idp = await issuer(t);
  idp.config.accounts[0].roles = ['moderator'];
  const base = await serve(t, 'dispatch', undefined, {identity: file(t, idp.config)});
  const path = base + '/api/notes/1';
  const outsider = await idp.issue({sub: 'subject-b', roles: ['moderator']});
  assert.equal((await fetch(path, {method: 'DELETE', headers: bearer(outsider)})).status, 403);
  assert.equal((await fetch(path, {method: 'DELETE', headers: bearer(await idp.issue())})).status, 204);
});

test('OIDC survives a cross-site browser return with scripts disabled', {skip: !process.env.HUM_BROWSER}, async t => {
  const {chromium} = await import('playwright');
  const idp = await issuer(t);
  const base = await serve(t, 'dispatch', undefined, {identity: file(t, idp.config)});
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  await page.getByRole('button', {name: 'Sign in with identity provider'}).click();
  await page.getByRole('link', {name: 'Continue to identity provider'}).click();
  await page.getByRole('link', {name: 'Continue to the app'}).click();
  await page.getByText('Signed in as alex').waitFor();
  await page.getByRole('button', {name: 'Sign out'}).click();
  await page.getByRole('button', {name: 'Sign in with identity provider'}).waitFor();
});

test('the mobile sign-in page offers both methods and opens the mapped account without scripts', {skip: !process.env.HUM_BROWSER}, async t => {
  const {chromium} = await import('playwright');
  const idp = await issuer(t), identity = file(t, {providers:{work:idp.config}});
  const base = await serve(t, 'fieldnotes', undefined, {identity, accounts:identity + '.sqlite', authMode:'local-oidc'});
  const browser = await chromium.launch({channel:process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled:false, viewport:{width:320,height:680}});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  await page.getByRole('form', {name:'Local account'}).getByLabel('Password', {exact:true}).waitFor();
  await page.getByRole('link', {name:'Create an account'}).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', {name:'Sign in with work'}).click();
  await page.getByRole('link', {name:'Continue to identity provider'}).click();
  await page.getByRole('link', {name:'Continue to the app'}).click();
  await page.goto(new URL(session, page.url()).href);
  await page.getByText('Signed in with your identity provider.').waitFor();
  await page.getByRole('button', {name:'Sign out'}).click();
  await page.getByRole('button', {name:'Sign in with work'}).waitFor();
});

test('named issuers require an explicit choice and bind the browser return to that issuer', async t => {
  const work = await issuer(t), school = await issuer(t);
  school.config.accounts = [{subject, user:'student', roles:['learner']}];
  const config = {providers:{work:work.config, school:school.config}};
  const service = await app(t, {config}), {send, origin} = service;
  const choose = await send('GET', session, {Accept:'text/html'});
  for (const name of ['work','school']) assert.ok(choose.text.includes(`value="${name}"`));
  for (const selection of ['login=1','provider=unknown','provider=work&provider=school'])
    assert.equal((await send('POST', session, {...form, Origin:origin}, selection)).status, 401);
  const a = await begin(service, {}, 'provider=work'), b = await begin(service, {}, 'provider=school');
  const callbackAs = (path, binding) => send('GET', path, {...navigation, Cookie:binding});
  const wrongIssuer = new URL(a.path, origin); wrongIssuer.searchParams.set('iss', school.config.issuer);
  assert.equal((await callbackAs(wrongIssuer.pathname + wrongIssuer.search, a.binding)).status, 401);
  wrongIssuer.searchParams.delete('iss');
  assert.equal((await callbackAs(wrongIssuer.pathname + wrongIssuer.search, a.binding)).status, 401);
  assert.equal((await callbackAs(b.path, a.binding)).status, 401);
  for (const [flow, expected, roles] of [[a,user,['editor']], [b,'student',['learner']]]) {
    const success = await callbackAs(flow.path, flow.binding); assert.equal(success.status, 200);
    assert.deepEqual(JSON.parse((await send('GET', '/', {Cookie:sessionCookie(success)})).text), {user:expected, roles, session:true});
  }
  const legit = await school.issue();
  assert.equal(JSON.parse((await send('GET', '/', bearer(legit))).text).user, 'student');
  assert.equal((await send('GET', '/', bearer(await school.issue({iss:work.config.issuer})))).status, 401);
  const open = providers => createServer({command:'hum', identity:file(t,{providers})});
  assert.throws(() => open({work:work.config, other:{...school.config, accounts:work.config.accounts}}));
  assert.throws(() => open({work:work.config, other:{...school.config, issuer:work.config.issuer}}));
});

test('invalid OIDC claims and signatures cannot mint a Hum cookie', async t => {
  const idp = await issuer(t), service = await app(t, idp);
  for (const options of [{claims: {nonce: 'unrelated'}}, {claims: {iss: 'https://different.test'}},
    {claims: {aud: audience}}, {claims: {azp: 'another-client'}}, {claims: {sub: 'not-mapped'}},
    {claims: {exp: epoch() - 10}}, {wrongKey: true}]) {
    idp.respondWith(options);
    const {path, binding} = await begin(service);
    const failed = await service.send('GET', path, {Cookie: binding});
    assert.equal(failed.status, 401); assert.equal(sessionCookie(failed), undefined);
  }
});

test('two hosts share a one-use OIDC return, session limits, mapping changes and logout', {skip: !process.env.HUM_TEST_REDIS}, async t => {
  const idp = await issuer(t), proxy = {origin: 'https://desk.test', secret: randomBytes(32).toString('hex')};
  idp.config.oauth.redirectUri = proxy.origin + callback;
  const options = {proxy, redis: process.env.HUM_TEST_REDIS, redisNamespace: randomBytes(12).toString('hex'), maxPerUser: 1};
  // Explicit and implicit HTTPS default ports identify the same public origin.
  const [a, b] = await Promise.all([app(t, idp, options), app(t, idp, {
    ...options, proxy: {...proxy, origin: proxy.origin + ':443'},
  })]);
  const headers = {'X-Hum-Proxy': proxy.secret, 'X-Hum-User': user};
  const {path, binding} = await begin(a, headers);
  const finish = app => app.send('GET', path, {...navigation, ...headers, Cookie: binding});
  const result = await finish(b);
  assert.equal(result.status, 200);
  assert.equal((await finish(a)).status, 401);
  const signedIn = {...headers, Cookie: sessionCookie(result)};
  assert.deepEqual(JSON.parse((await a.send('GET', '/', signedIn)).text), {user, roles:['editor'], session:true});
  const login = {...headers, ...bearer(await idp.issue()), Origin: proxy.origin};
  assert.equal((await a.send('POST', session, login)).status, 429);
  idp.config.accounts[0].roles = [];
  const changed = await app(t, idp, options);
  assert.equal((await changed.send('GET', '/', signedIn)).status, 401);
  assert.equal((await a.send('DELETE', session, {...signedIn, Origin: proxy.origin})).status, 204);
  assert.equal((await b.send('GET', '/', signedIn)).status, 401);
  const results = await Promise.all([a.send('POST', session, login), b.send('POST', session, login)]);
  assert.deepEqual(results.map(r => r.status).sort(), [204, 429]);
});

test('pending flows expire; account/global limits and upstream expiry bound local sessions', async t => {
  const idp = await issuer(t), service = await app(t, idp, {maxSessions: 1, maxPerUser: 1});
  const {send, origin} = service;
  const start = performance.now(); let elapsed = 0;
  t.mock.method(performance, 'now', () => start + elapsed);
  const old = await begin(service);
  elapsed = 301_000;
  assert.equal((await send('GET', old.path, {Cookie: old.binding})).status, 401);
  const token = await idp.issue({exp: epoch() + 30});
  const login = async value => send('POST', session, {Origin: origin, ...bearer(value)});
  const first = await login(token); assert.equal(first.status, 204);
  assert.equal((await login(token)).status, 429);
  const alternate = await idp.issue({sub: 'subject-b'});
  assert.equal((await login(alternate)).status, 503);
  const during = await begin(service);
  assert.equal((await send('GET', during.path, {Cookie: during.binding})).status, 429);
  elapsed += 30_001;
  assert.equal((await send('GET', '/', {Cookie: sessionCookie(first)})).status, 401);
  assert.equal((await login(alternate)).status, 204);
});

test('proxy and verified identity must name the same local account, including on a callback', async t => {
  const idp = await issuer(t), proxy = {origin: 'https://board.test', secret: randomBytes(32).toString('hex')};
  idp.config.oauth.redirectUri = proxy.origin + callback;
  const service = await app(t, idp, {proxy}), {send} = service;
  const transport = {'X-Hum-Proxy': proxy.secret, 'X-Hum-User': user}, bob = {...transport, 'X-Hum-User': 'bob'};
  const jwt = bearer(await idp.issue());
  assert.equal((await send('GET', '/', jwt)).status, 403);
  assert.equal((await send('GET', '/', {...bob, ...jwt})).status, 401);
  assert.equal((await send('GET', '/', {...transport, ...jwt})).status, 200);
  const {path, binding} = await begin(service, transport);
  assert.equal((await send('GET', path, {...navigation, Cookie: binding})).status, 403);
  assert.equal((await send('GET', path, {...navigation, ...bob, Cookie: binding})).status, 401);
  const success = await send('GET', path, {...navigation, ...transport, Cookie: binding});
  assert.equal(success.status, 200);
  assert.match(sessionCookie(success), /^__Host-hum=/);
  assert.ok(success.cookies.every(c => c.includes('; Secure')));
  assert.equal((await send('GET', '/', {...bob, Cookie: sessionCookie(success)})).status, 401);
});

test('confidential browser-only clients authenticate to the token endpoint without enabling direct bearer access', async t => {
  const idp = await issuer(t), secret = `test: +/${randomBytes(24).toString('hex')}`;
  const name = 'HUM_TEST_OIDC_' + randomBytes(8).toString('hex').toUpperCase();
  process.env[name] = secret; t.after(() => { delete process.env[name]; });
  delete idp.config.audience;
  idp.config.oauth.clientSecretEnv = name;
  idp.respondWith({secret});
  const service = await app(t, idp), {send} = service;
  assert.equal((await send('GET', '/', bearer(await idp.issue()))).status, 401);
  const {path, binding} = await begin(service);
  const loggedIn = await send('GET', path, {Cookie: binding});
  assert.equal(loggedIn.status, 200);
  assert.equal((await send('GET', '/', {Cookie: sessionCookie(loggedIn)})).status, 200);
  assert.ok(!JSON.stringify(service.logs).includes(secret));
});

test('OIDC requests exactly the pinned scopes without granting them as Hum roles', async t => {
  const idp = await issuer(t, 'openid profile editor'), {oauth} = idp.config;
  oauth.scopes = ['openid', 'profile', 'editor'];
  idp.config.accounts[0].roles = [];
  const host = 'hum-4317.localhost:4317', identity = createIdentity(JSON.stringify(idp.config), false);
  const {location, binding} = await identity.start('', host);
  const authorized = await fetch(location, {redirect:'manual'});
  assert.equal(authorized.status, 302);
  const {account} = await identity.finish(host, new URL(authorized.headers.get('location')).searchParams, binding);
  assert.equal(account.user, user); assert.deepEqual(account.roles, []);
  for (const scopes of [[], ['profile'], 'openid', ['openid', 'openid'], ['openid', 'a b'], ['openid', 'a\nb'],
    ['openid', '"'], ['openid', 'a\\b'], ['openid', 'é'], ['openid', null], ['openid', 'a'.repeat(129)],
    ['openid', ...Array.from({length:16}, (_, i) => `scope${i}`)]]) {
    oauth.scopes = scopes;
    assert.throws(() => createIdentity(JSON.stringify(idp.config), false), /scopes/);
  }
});

test('offline identity check validates deployment and reports callbacks without exposing credentials', t => {
  const origin = 'https://app.example', env = {...process.env, HUM_PREFLIGHT_TEST_SECRET: 'private-secret-value'};
  const config = {issuer: 'https://issuer.invalid', jwksUri: 'https://issuer.invalid/jwks?key=private-query', audience,
    accounts: [{subject: 'private-subject', user: 'private-user', roles: []}]};
  const oauth = {clientId: 'private-client', authorizationEndpoint: 'https://issuer.invalid/login',
    tokenEndpoint: 'https://issuer.invalid/token', clientSecretEnv: 'HUM_PREFLIGHT_TEST_SECRET', redirectUri: origin + callback};
  const providers = {api: config, staff: {...config, issuer: 'https://second.invalid', accounts: [{subject, user, roles: []}], oauth}};
  function check(config, ...flags) {
    const {status, stdout, stderr} = spawnSync('./hum', ['identity', 'check', file(t, config), ...flags], {encoding: 'utf8', env});
    assert.doesNotMatch(stdout + stderr, /private-|SENSITIVE|at (file:|async )/);
    return {status, stdout, stderr};
  }
  const release = check({providers}, '--origin', origin + ':443');
  assert.equal(release.status, 0, release.stderr);
  assert.match(release.stdout, /api: .*bearer/i);
  assert.match(release.stdout, /staff: .*browser/i);
  assert.ok(release.stdout.includes(origin + callback));
  assert.match(check({providers}, '--origin', 'https://elsewhere.invalid').stderr, /redirectUri/);
  assert.match(check({providers}, '--origin', origin + '/?SENSITIVE').stderr, /origin/);
  assert.match(check({providers}).stderr, /redirectUri/);
  delete oauth.redirectUri;
  const dev = check({providers});
  assert.equal(dev.status, 0, dev.stderr); assert.match(dev.stdout, /hum-4317\.localhost:4317\/_hum\/callback/);
  delete env.HUM_PREFLIGHT_TEST_SECRET;
  const missing = check({providers});
  assert.notEqual(missing.status, 0); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /clientSecretEnv/);
  oauth.SENSITIVE = 'secret';
  assert.match(check({providers}).stderr, /oauth/);
});

test('JWT-only hosts do not start browser authorization transactions', async t => {
  const idp = await issuer(t); delete idp.config.oauth;
  const {send, origin} = await app(t, idp);
  assert.equal((await send('POST', session, {...form, Origin: origin}, 'login=1')).status, 401);
  assert.equal((await send('GET', callback)).status, 401);
  assert.equal((await send('GET', callback, bearer(await idp.issue()))).status, 200);
  assert.equal((await send('GET', '/', bearer(await idp.issue()))).status, 200);
});

test('invalid identity configuration fails synchronously instead of accepting anonymous requests', t => {
  const base = {issuer: 'https://issuer.test', jwksUri: 'https://issuer.test/keys', audience,
    accounts: [{subject, user, roles: ['reader']}]};
  const open = (config, options) => createServer({command: 'hum', identity: file(t, config), ...options});
  for (const change of [{algorithm: 'HS256'}, {audience: undefined}, {jwksUri: 'http://issuer.test/keys'},
    {jwksUri: 'http://127.0.0.1/keys'}, {accounts: [...base.accounts, ...base.accounts]}])
    assert.throws(() => open({...base, ...change}));
  for (const roles of [['x'.repeat(49)], Array.from({length: 17}, (_, i) => `r${i}`), ['admin viewer'], ['é'], ['read', 'read']])
    assert.throws(() => open({...base, accounts: [{subject, user, roles}]}));
  assert.throws(() => open(base, {keys: file(t, base)}));
});
