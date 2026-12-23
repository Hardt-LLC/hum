import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const host = '127.0.0.1';
const signal = () => AbortSignal.timeout(5000);
const event = (emitter, name) => once(emitter, name, {signal: signal()});
const note = body => ({kind: 'Note', body, tag: randomBytes(16).toString('hex')});
async function relay(t, settings = {}) {
  const portFinder = createServer().listen(0, host);
  await once(portFinder, 'listening');
  const {port} = portFinder.address();
  await new Promise(resolve => portFinder.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUM_')));
  const child = spawn('./hum', ['native', 'examples/relay', String(port)], {env: {...env, HUM_NATIVE_WORKERS:'8', ...settings}, stdio:['ignore','ignore','pipe']});
  let log = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-4096); });
  const stopped = once(child, 'close');
  t.after(async () => { child.kill('SIGTERM'); await stopped; });
  const base = `http://${host}:${port}`;
  const until = Date.now() + 20000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < until) {
    try {
      const res = await fetch(base + '/history', {method:'HEAD', signal:signal()});
      assert.equal(res.status, settings.HUM_NATIVE_KEYS ? 401 : 200);
      return base;
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      await delay(50);
    }
  }
  throw Error('Native Relay did not start: ' + log);
}
async function socket(t, base, headers = {}) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/socket', {origin:base, headers});
  t.after(() => ws.terminate());
  await event(ws, 'open');
  return ws;
}
async function feed(t, base, headers = {}) {
  const res = await new Promise((resolve,reject) => request(base + '/events', {headers}, resolve).on('error',reject).end());
  t.after(() => res.destroy());
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^text\/event-stream\b/);
  const lines = createInterface({input:res})[Symbol.asyncIterator]();
  // Consume the greeting, so a stalled handshake cannot pass for an idle stream.
  assert.equal((await lines.next()).value, ': connected');
  assert.equal((await lines.next()).value, '');
  return {res, lines, async message() {
    const values = [];
    while (true) {
      const {value:line, done} = await lines.next();
      assert.ok(!done, 'EOF before publication');
      if (!line && values.length) return JSON.parse(values.join('\n'));
      if (line.startsWith('data: ')) values.push(line.slice(6));
    }
  }};
}
const post = (base, body, headers = {}) => fetch(base + '/socket', {method:'POST', headers:{'Content-Type':'text/plain', ...headers}, body:JSON.stringify(body), signal:signal()});
const sessionHeaders = key => ({Authorization:`Bearer ${key}`});
const upgrade = {'Upgrade':'websocket', 'Connection':'Upgrade', 'Sec-WebSocket-Version':'13', 'Sec-WebSocket-Key':'dGhlIHNhbXBsZSBub25jZQ=='};
function handshake(base, path, headers, method = 'GET', body) {
  return new Promise((resolve,reject) => {
    const req = request(base + path, {method, headers, signal:signal()}, res => { res.resume(); resolve(res); });
    req.once('upgrade', (res, transport) => { transport.destroy(); resolve(res); });
    req.once('error', reject).end(body);
  });
}

test('native upgrade validates the offer, same origin and route before switching protocols', {timeout:30000}, async t => {
  const base = await relay(t);
  const headers = {...upgrade, Origin:base};
  for (const [key, expected] of [
    [upgrade['Sec-WebSocket-Key'], 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='],
    ['MDEyMzQ1Njc4OUFCQ0RFRg==', 'pnL6omb3MSKYnUzHgi0MFLCWfLc='],
  ]) {
    const res = await handshake(base, '/socket', {...headers, 'Sec-WebSocket-Key':key});
    assert.equal(res.statusCode, 101);
    assert.equal(res.headers['sec-websocket-accept'], expected);
  }
  for (const [path, fields, method, code] of [
    ['/socket', upgrade, 'GET', 403], ['/socket', {...headers, Origin:'http://elsewhere.invalid'}, 'GET', 403],
    ['/socket', {...headers, Connection:'keep-alive'}, 'GET', 400], ['/socket', {...headers, 'Sec-WebSocket-Key':'aGVsbG8='}, 'GET', 400],
    ['/socket', {...headers, 'Sec-WebSocket-Version':'8'}, 'GET', 400], ['/socket', headers, 'POST', 400],
    ['/history', headers, 'GET', 400], ['/events', headers, 'GET', 400],
  ]) assert.equal((await handshake(base, path, fields, method)).statusCode, code, `${method} ${path}`);
  const body = JSON.stringify(note('Not an HTTP write'));
  const invalidWrite = await handshake(base, '/socket', {...headers, 'Content-Type':'text/plain', 'Content-Length':Buffer.byteLength(body)}, 'POST', body);
  assert.equal(invalidWrite.statusCode, 400);
  const ordinary = await fetch(base + '/socket');
  assert.equal(ordinary.status, 426);
  assert.equal(ordinary.headers.get('upgrade'), 'websocket');
  const head = await fetch(base + '/events', {method:'HEAD'});
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /^text\/event-stream\b/);
  assert.deepEqual(await (await fetch(base + '/history')).json(), []);
});

test('native workers deliver only committed HTTP and fragmented WS messages to both transports', {timeout:35000}, async t => {
  const store = await mkdtemp(join(tmpdir(), 'hum-native-wire-'));
  t.after(() => rm(store, {recursive:true, force:true}));
  const base = await relay(t, {HUM_NATIVE_STORE:store});
  // Each of eight workers has at most eight clients: nine simultaneous WS peers
  // cannot all be serviced by the same worker, regardless of accept scheduling.
  const peers = await Promise.all(Array.from({length:9}, () => socket(t, base)));
  const sender = peers[0], observer = await feed(t, base);
  const watch = () => Promise.all([observer.message(), ...peers.map(async ws => JSON.parse((await event(ws,'message'))[0]))]);
  const draft = note('x'.repeat(126) + ' <ok> & café\nSecond line.');
  const accepted = watch();
  const bytes = Buffer.from(JSON.stringify(draft));
  const split = bytes.indexOf(Buffer.from('é')) + 1; // A UTF-8 character spans continuation frames.
  sender.send(bytes.subarray(0,split), {binary:false, fin:false});
  const pong = event(sender,'pong');
  sender.ping('interleave');
  assert.equal((await pong)[0].toString(), 'interleave');
  sender.send(bytes.subarray(split), {fin:true});
  const entry = {id:1,kind:draft.kind,body:draft.body};
  for (const m of await accepted) assert.deepEqual(m, {entry,tag:draft.tag});
  const saved = await readFile(join(store,'snapshot.json'),'utf8');
  assert.deepEqual(JSON.parse(saved), [{...entry,tag:draft.tag}]);
  assert.equal((await post(base,note('   '))).status, 422);
  // Inject and remove the obstruction on the listener's filesystem. Docker Desktop
  // can still see a host-deleted entry during the very next exclusive create.
  const run = promisify(execFile);
  const {stdout} = await run('docker', ['ps', '--filter', 'volume=/state', '--format', '{{.ID}}\t{{.Ports}}']);
  const rows = stdout.trim().split('\n').filter(row => row.split('\t')[1]?.split(', ').includes(`${new URL(base).host}->4317/tcp`));
  assert.equal(rows.length, 1, `expected one snapshot mount for ${base}`);
  const stage = command => run('docker', ['exec', rows[0].split('\t')[0], command, '/state/snapshot.tmp']);
  const next = note('From plain HTTP'), second = watch();
  assert.equal((await post(base,draft)).status, 204); // A replay must not reach any of the waiting peers.
  await stage('mkdir');
  try {
    assert.equal((await post(base,next)).status, 500);
    assert.equal(await readFile(join(store,'snapshot.json'),'utf8'), saved);
    assert.deepEqual(await (await fetch(base + '/history')).json(), [entry]);
  } finally { await stage('rmdir'); }
  assert.equal((await post(base,next)).status, 204);
  for (const m of await second) assert.deepEqual(m, {tag:next.tag,entry:{id:2,kind:'Note',body:next.body}});
  for (const [ws, send, code] of [
    [peers[1], w => w.send('bad frame', {mask:false}), 1002],
    [peers[2], w => w.send(Buffer.from([0xff]), {binary:false}), 1007],
    [peers[3], w => w.send(Buffer.from([1,2,3])), 1003],
    [peers[4], w => w.send('x'.repeat(16385)), 1009],
    [peers[5], w => w.send(JSON.stringify(note('   '))), 1008],
    [peers[6], w => w.close(1000,'bye'), 1000],
    [peers[7], w => w.send(JSON.stringify(next)), 1008],
  ]) {
    const closed = event(ws,'close'); send(ws);
    assert.equal((await closed)[0], code);
  }
  assert.equal((await (await fetch(base + '/history')).json()).length, 2);
  // The stored id is assigned under the commit lock, independently of arrival order.
  const sent = Array.from({length:12}, (_, i) => note(`Concurrent ${i}`));
  const messages = Promise.all(sent.map(draft => post(base,draft)));
  for (let id = 3; id < 3 + sent.length; id++) assert.equal((await observer.message()).entry.id, id);
  for (const res of await messages) assert.equal(res.status,204);
});

test('native Relay restores untagged history and remembers new sends across restarts', {timeout:30000}, async t => {
  const store = await mkdtemp(join(tmpdir(), 'hum-relay-upgrade-'));
  t.after(() => rm(store, {recursive:true, force:true}));
  const legacy = {id:1,kind:'Note',body:'Before upgrade'};
  await writeFile(join(store,'snapshot.json'), JSON.stringify([legacy]), {mode:0o600});
  const sent = note('During upgrade');
  await t.test('commit to the existing room', async t => {
    const base = await relay(t, {HUM_NATIVE_STORE:store});
    assert.equal((await post(base,sent)).status, 204);
  });
  const base = await relay(t, {HUM_NATIVE_STORE:store});
  assert.equal((await post(base,sent)).status, 204);
  assert.equal((await post(base,{...sent,body:'Changed'})).status, 409);
  assert.equal((await post(base,note(sent.body))).status, 204);
  assert.deepEqual(await (await fetch(base + '/history')).json(), [legacy,
    {id:2,kind:'Note',body:sent.body}, {id:3,kind:'Note',body:sent.body}]);
});

test('revoking a native session stops WS and SSE delivery while the issuer can still publish', {timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hum-native-live-keys-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const key = randomBytes(32).toString('hex'), limited = randomBytes(32).toString('hex'), keys = join(dir,'keys');
  await writeFile(keys, `writer - ${key}\nother - ${limited}\n`, {mode:0o600});
  const base = await relay(t, {HUM_NATIVE_KEYS:keys, HUM_NATIVE_SESSION_TTL:'60', HUM_NATIVE_RATE_LIMIT:'5'});
  const issuer = sessionHeaders(key);
  const res = await fetch(base + '/_hum/native/session',{method:'POST',headers:issuer});
  assert.equal(res.status,201);
  const session = sessionHeaders((await res.json()).token);
  const ws = await socket(t,base,session), sse = await feed(t,base,session);
  const leaked = [];
  ws.on('message', data => leaked.push(data.toString()));
  const closed = event(ws,'close');
  const ended = (async () => { for await (const line of sse.lines) if (line.startsWith('data:')) leaked.push(line); })();
  assert.equal((await fetch(base + '/_hum/native/session',{method:'DELETE', headers:session})).status,204);
  assert.equal((await post(base,note('After revocation'),issuer)).status,204);
  assert.equal((await closed)[0],1008);
  await ended;
  assert.deepEqual(leaked,[]);

  // A handshake costs one request. Four complete posts spend the remaining
  // quota; sending them as frames instead of HTTP must not bypass this limit.
  const metered = await socket(t,base,sessionHeaders(limited));
  for (let n = 0; n < 4; n++) {
    const accepted = event(metered,'message'), draft = note(`Metered ${n}`);
    metered.send(JSON.stringify(draft));
    assert.equal(JSON.parse((await accepted)[0]).tag, draft.tag);
  }
  const denied = event(metered,'close');
  metered.send(JSON.stringify(note('Over quota')));
  assert.equal((await denied)[0], 1008);
  const history = await fetch(base + '/history',{headers:issuer});
  assert.equal(history.status,200);
  assert.equal((await history.json()).length,5);
});

test('native Relay runs the supplied client and delivers a browser post to another tab', {timeout:35000}, async t => {
  const base = await relay(t);
  const {chromium} = await import('playwright');
  const browser = await chromium.launch({channel:process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const a = await browser.newPage(), b = await browser.newPage();
  // A browser without WebSockets must still be able to catch up, write and
  // receive committed updates from a full-duplex peer on the native server.
  await a.addInitScript(() => { delete window.WebSocket; });
  for (const page of [a,b]) { page.setDefaultTimeout(5000); await page.goto(base); await page.getByText('Live',{exact:true}).waitFor(); }
  await a.getByLabel('Message').fill('Reached another tab.');
  await a.getByRole('button',{name:'Post update'}).click();
  await b.getByText('Reached another tab.',{exact:true}).waitFor();
  await a.getByRole('listitem').filter({hasText:'Reached another tab.'}).waitFor();
  assert.equal(await a.getByLabel('Message').inputValue(),'');
  await b.getByLabel('Message').fill('Back over SSE.');
  await b.getByRole('button',{name:'Post update'}).click();
  await a.getByRole('listitem').filter({hasText:'Back over SSE.'}).waitFor();
});
