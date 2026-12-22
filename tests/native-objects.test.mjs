import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const binary = 'application/octet-stream';
const files = '/api/files';
const bearer = key => ({Authorization:`Bearer ${key}`});

async function fixture(t, workers, enabled, existing = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'hum-objects-'));
  const objects = join(dir, 'objects'), keys = join(dir, 'keys');
  const operator = randomBytes(32).toString('hex'), viewer = randomBytes(32).toString('hex');
  await mkdir(objects, {mode:0o700});
  for (let n = 0; n < existing; n += 32) {
    await Promise.all(Array.from({length:Math.min(32, existing - n)}, (_, i) =>
      writeFile(join(objects, `hum-${(n + i).toString(16).padStart(32, '0')}.blob`), '', {mode:0o600})));
  }
  await writeFile(keys, `operator operator ${operator}\nviewer - ${viewer}\n`, {mode:0o600});
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const {port} = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
  Object.assign(env, {HUM_NATIVE_KEYS:keys, HUM_NATIVE_WORKERS:String(workers)});
  if (enabled) env.HUM_NATIVE_UPLOAD_DIR = objects;
  const child = spawn('./hum', ['native', 'examples/native', String(port)], {env, stdio:['ignore','ignore','pipe']});
  const stopped = once(child, 'close');
  let log = '';
  child.stderr.setEncoding('utf8').on('data', text => { log = (log + text).slice(-4096); });
  t.after(async () => { child.kill(); try { await stopped; } finally { await rm(dir, {recursive:true, force:true}); } });
  const send = (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options);
  const until = Date.now() + 20000;
  for (;;) {
    if (Date.now() >= until || child.exitCode !== null || child.signalCode !== null) throw Error(`Native listener did not start: ${log}`);
    try { assert.equal((await send('/', {method:'HEAD'})).status, 401); break; }
    catch (e) { if (!['ECONNREFUSED','ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(e.cause?.code)) throw e; await delay(50); }
  }
  const post = (body, type = binary, key = operator) => send(files, {method:'POST', body, headers:{'Content-Type':type, ...(key && bearer(key))}});
  return {send, post, objects, operator, viewer, port};
}

for (const workers of [1, 2]) test(`native objects authorize, preserve bytes and bound reads (${workers} workers)`, {timeout:35000}, async t => {
  const {send, post, objects, operator, viewer, port} = await fixture(t, workers, true);
  const id = 'a'.repeat(32), metadata = JSON.stringify({id, size:1, name:'', content_type:binary});
  assert.equal((await post('x', binary, null)).status, 401);
  assert.equal((await post('x', binary, viewer)).status, 403);
  assert.equal((await post(metadata, 'hum/upload')).status, 415);
  assert.equal((await post(metadata, 'application/json')).status, 415);
  assert.equal((await post(Buffer.alloc(65537))).status, 413);
  assert.deepEqual(await readdir(objects), []);

  const headers = bearer(operator), ids = new Set();
  const payload = Buffer.alloc(65536);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255;
  for (const bytes of [payload, Buffer.alloc(0)]) {
    const response = await post(bytes);
    assert.equal(response.status, 201);
    const receipt = await response.json();
    assert.match(receipt.id, /^[a-f0-9]{32}$/);
    assert.ok(!ids.has(receipt.id)); ids.add(receipt.id);
    assert.deepEqual(receipt, {id:receipt.id, size:bytes.length, name:'', content_type:binary});
    const path = `${files}/${receipt.id}`;
    assert.equal((await send(path)).status, 401);
    assert.equal((await send(path, {headers:bearer(viewer)})).status, 403);
    for (const method of ['HEAD','GET']) {
      const res = await send(path, {method, headers});
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String(bytes.length));
      assert.equal(res.headers.get('content-disposition'), 'attachment');
      assert.equal(res.headers.get('content-type'), binary);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes);
    }
    assert.equal((await send(`/objects/hum-${receipt.id}.blob`, {headers})).status, 404);
  }
  for (const bad of ['not-an-id', id.toUpperCase(), id]) assert.equal((await send(`${files}/${bad}`, {headers})).status, 404);
  assert.equal((await send(`${files}/..%2fkeys`, {headers})).status, 400);
  const entry = join(objects, `hum-${id}.blob`);
  const ordinary = join(objects, 'private-note');
  await writeFile(ordinary, 'not an uploaded object', {mode:0o600});
  await symlink('private-note', entry);
  assert.equal((await send(`${files}/${id}`, {headers})).status, 404);
  await rm(entry);
  await link(ordinary, entry);
  assert.equal((await send(`${files}/${id}`, {headers})).status, 404);
  await rm(entry);
  await writeFile(entry, Buffer.alloc(65537), {mode:0o600});
  assert.equal((await send(`${files}/${id}`, {method:'HEAD', headers})).status, 404);
  const before = (await readdir(objects)).sort();
  // Change the mode in the listener's filesystem. Docker Desktop can cache
  // the old mode across a host chmod. The first POST must fail, without retries.
  const run = promisify(execFile);
  const {stdout} = await run('docker', ['ps', '--filter', 'volume=/objects', '--format', '{{.ID}}\t{{.Ports}}']);
  const rows = stdout.trim().split('\n').filter(row => row.split('\t')[1]?.split(', ').includes(`127.0.0.1:${port}->4318/tcp`));
  assert.equal(rows.length, 1, `expected one object volume on port ${port}`);
  await run('docker', ['exec', rows[0].split('\t')[0], 'chmod', '0770', '/objects']);
  try {
    assert.equal((await post(payload)).status, 503);
    assert.equal((await send(`${files}/${[...ids][0]}`, {headers})).status, 503);
    assert.deepEqual((await readdir(objects)).sort(), before);
  } finally { await chmod(objects, 0o700); }
});

test('concurrent empty uploads share the last slot with existing objects', {timeout:35000}, async t => {
  const {post, objects} = await fixture(t, 2, true, 1023);
  const results = await Promise.all([post(''), post('')]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 507]);
  assert.equal((await readdir(objects)).length, 1024);
});

test('keyed native app without object storage rejects uploads and downloads', {timeout:30000}, async t => {
  const {send, post, objects, operator} = await fixture(t, 1, false);
  assert.equal((await post(Buffer.from([0xff]))).status, 415);
  assert.equal((await send(`${files}/${'a'.repeat(32)}`, {headers:bearer(operator)})).status, 501);
  assert.deepEqual(await readdir(objects), []);
});
