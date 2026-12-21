import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createFiles } from '../host/files.mjs';

function roots(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-files-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const staticDir = join(dir, 'public'), uploadDir = join(dir, 'uploads');
  mkdirSync(staticDir); mkdirSync(uploadDir);
  return {dir, staticDir, uploadDir};
}

const binary = 'application/octet-stream';
const multipart = 'multipart/form-data';
const bytes = Buffer.from([0, 0xff, 0xc0, 10, 13, 0x80, 65, 0]);
function incoming(type, ...chunks) {
  return Object.assign(Readable.from(chunks), {method: 'POST', headers: {'content-type': type}});
}

// The host must enforce byte limits even without Content-Length, and must not
// interpret a valid prefix of the body as a complete multipart envelope.
test('upload parser rejects excess bytes, additional parts and ambiguous metadata before saving', async t => {
  const {uploadDir} = roots(t), files = createFiles({uploadDir});
  const max = Buffer.alloc(1024 * 1024);
  const upload = await files.read(incoming(binary, max), binary);
  assert.equal(JSON.parse(upload.body).size, max.length);
  await assert.rejects(files.read(incoming(binary, max, bytes), binary), {status: 413});
  const type = `${multipart}; boundary=x`, open = '--x\r\n', end = '\r\n--x--';
  const disabled = createFiles({});
  await assert.rejects(disabled.read(incoming(type, max, Buffer.alloc(8192)), multipart), {status: 413});
  const header = 'Content-Disposition: form-data; name="file"; filename="a.bin"';
  for (const body of [open + header + '\r\n\r\ncut short', open + header + '\r\n\r\na\r\n' + open + header + '\r\n\r\nb' + end,
    open + header + '\r\n' + header + '\r\n\r\na' + end, open + header + '; filename="b"\r\n\r\na' + end,
    open + 'Content-Disposition: form-data; name="file"\r\n\r\na' + end]) {
    await assert.rejects(files.read(incoming(type, Buffer.from(body)), multipart), {status: 400});
  }
  const over = incoming(type, Buffer.from(open + header + '\r\n\r\n'), max, bytes, Buffer.from(end));
  await assert.rejects(files.read(over, multipart), {status: 413});
  for (const badType of [multipart, type + '; boundary=y']) {
    await assert.rejects(files.read(incoming(badType, bytes), multipart), {status: 400});
  }
  assert.deepEqual(readdirSync(uploadDir), []);
});

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
function png({width = 1, height = 1, pixels = [0, 20, 40, 60], compressed, extra = []} = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), ...extra,
    chunk('IDAT', compressed ?? deflateSync(Buffer.from(pixels))), chunk('IEND', Buffer.alloc(0))]);
}

test('inline PNG validation checks bounds, scanlines, checksums and the complete compressed image before saving', async t => {
  const {uploadDir} = roots(t), files = createFiles({uploadDir});
  const good = png(), badCRC = Buffer.from(good); badCRC[29] ^= 1;
  const blocks = Array(1022).fill(chunk('IDAT', Buffer.alloc(0)));
  for (const data of [Buffer.from('<svg/>'), badCRC, good.subarray(0, -12), Buffer.concat([good, bytes]),
    png({extra: blocks}),
    png({width: 0}), png({width: 2049}), png({width: 2048, height: 2048}), png({pixels: [0]}),
    png({pixels: [5, 20, 40, 60]}), png({pixels: Buffer.alloc(8192)}), png({compressed: bytes}),
    png({compressed: Buffer.concat([deflateSync(Buffer.from([0, 1, 2, 3])), bytes])}),
    png({extra: [chunk('ABCD', bytes)]}), png({extra: [chunk('acTL', bytes)]})]) {
    const upload = await files.read(incoming(binary, data), binary);
    await assert.rejects(files.save(upload, true), {status: 422});
  }
  assert.deepEqual(readdirSync(uploadDir), []);
  const withinLimit = png({extra: blocks.slice(1)});
  await files.save(await files.read(incoming(binary, withinLimit), binary), true);
  assert.equal(readdirSync(uploadDir).length, 1);
});

test('only validated objects can be served inline, including after restart; metadata is stripped', async t => {
  const {uploadDir} = roots(t);
  let files = createFiles({uploadDir});
  const clean = png(), tagged = png({extra: [chunk('tEXt', Buffer.from('Description\0location'))]});
  const image = await files.read(incoming(binary, tagged), binary), other = await files.read(incoming(binary, tagged), binary);
  await files.save(image, true); await files.save(other);
  files = createFiles({uploadDir});
  const server = createServer(async (req, res) => {
    const [, mode, id] = req.url.split('/');
    try { await files.download(req, res, id, mode === 'inline'); } catch (e) { res.writeHead(e.status ?? 500).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const method of ['GET', 'HEAD']) {
    const r = await fetch(`${base}/inline/${image.id}`, {method});
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('content-length'), String(clean.length));
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : clean);
    assert.equal((await fetch(`${base}/inline/${other.id}`, {method})).status, 404);
  }
  const r = await fetch(`${base}/download/${other.id}`);
  assert.equal(r.headers.get('content-disposition'), 'attachment'); assert.deepEqual(Buffer.from(await r.arrayBuffer()), tagged);
  writeFileSync(join(uploadDir, `hum-${image.id}.png`), Buffer.alloc(clean.length));
  assert.equal((await fetch(`${base}/inline/${image.id}`)).status, 404);
});

test('file roots cannot overlap or use a symlink as the configured directory', t => {
  const {dir, staticDir, uploadDir} = roots(t);
  const alias = join(dir, 'alias'); symlinkSync(uploadDir, alias, 'dir');
  assert.throws(() => createFiles({staticDir: alias}));
  assert.throws(() => createFiles({uploadDir: alias}));
  assert.throws(() => createFiles({staticDir: dir, uploadDir}));
  assert.throws(() => createFiles({staticDir, uploadDir: dir}));
});

test('published files survive restart; replacing an object with a symlink does not redirect a download', async t => {
  const {dir, staticDir, uploadDir} = roots(t);
  writeFileSync(join(staticDir, 'example.txt'), 'Published');
  const outside = join(dir, 'other'); writeFileSync(outside, 'Private');
  symlinkSync(outside, join(staticDir, 'alias.txt'));
  let files = createFiles({staticDir, uploadDir});
  const server = createServer(async (req, res) => {
    try {
      if (await files.serve(req, res, req.url)) return;
      if (req.method === 'POST') {
        const upload = await files.read(req, multipart);
        await files.save(upload);
        res.writeHead(201).end(upload.body);
      } else {
        await files.download(req, res, req.url.slice(1));
      }
    } catch (e) { res.writeHead(e.status ?? 500).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/`, form = new FormData();
  const asset = await fetch(base + 'static/example.txt', {method: 'HEAD'});
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('Content-Length'), '9');
  assert.equal(await asset.text(), '');
  assert.equal((await fetch(base + 'static/alias.txt')).status, 404);
  assert.equal((await fetch(base + 'static/%2e%2e%2fother')).status, 404);
  assert.equal((await fetch(base + 'static/example.txt', {method: 'POST'})).status, 405);
  form.append('file', new Blob([bytes], {type: binary}), 'copy.bin');
  const created = await fetch(base, {method: 'POST', body: form});
  assert.equal(created.status, 201);
  const {id} = await created.json();
  files = createFiles({uploadDir});
  const fetched = await fetch(base + id);
  assert.equal(fetched.status, 200);
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), bytes);
  const [object] = readdirSync(uploadDir), path = join(uploadDir, object);
  rmSync(path); symlinkSync(outside, path);
  assert.equal((await fetch(base + id)).status, 404);
  files = createFiles({uploadDir});
  assert.equal((await fetch(base + id, {method: 'HEAD'})).status, 404);
});

test('direct Node host startup does not silently ignore native access settings', () => {
  for (const name of ['HUM_NATIVE_KEYS', 'HUM_NATIVE_SESSION_TTL', 'HUM_NATIVE_RATE_LIMIT', 'HUM_NATIVE_TIMING']) {
    const result = spawnSync(process.execPath, ['host/server.mjs', '--', process.execPath, '-e', 'process.exit(0)'],
      {env:{PATH:process.env.PATH, [name]:'private-native-credentials'}, encoding:'utf8', timeout:3000});
    assert.equal(result.status, 1); assert.ok(result.stderr.includes(name));
    assert.doesNotMatch(result.stderr, /private-native-credentials/);
  }
});

test('a failed S3 put rolls back the Fieldnotes illustration and its SQL revision', async t => {
  const {testClient} = await import('../host/testing.mjs');
  const service = createServer((req, res) => { req.resume(); res.writeHead(403).end('private provider detail'); });
  service.listen(0, '127.0.0.1'); await once(service, 'listening');
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  const {dir} = roots(t), s3 = join(dir, 's3.json'), keys = join(dir, 'keys');
  writeFileSync(s3, JSON.stringify({endpoint:`http://127.0.0.1:${service.address().port}`, region:'us-east-1',
    bucket:'private-uploads', accessKeyId:'alice', secretAccessKey:'test-only'}), {mode:0o600});
  const key = execFileSync('./hum', ['key', 'alice', keys], {encoding:'utf8'}).trim();
  const init = {headers:{Authorization:`Bearer ${key}`}};
  const app = await testClient(t, {pkg:'examples/fieldnotes', keys, s3});
  const created = await app.json('POST', '/api/posts', {title:'A private draft', body:'Attach a sketch.'}, init);
  assert.equal(created.status, 201);
  const before = await created.json(), post = `/api/posts/${before.id}`, form = new FormData();
  form.append('file', new Blob([png()], {type:'image/png'}), 'sketch.png');
  const refused = await app.request(`${post}/image?revision=1`, {...init, method:'POST', body:form});
  assert.equal(refused.status, 503); assert.doesNotMatch(await refused.text(), /private provider detail/);
  assert.deepEqual(await (await app.request(post, init)).json(), before);
  assert.equal((await app.request(`${post}/image`, init)).status, 404);
});

test('gateway saves only authorized uploads and serves their exact bytes through GET and HEAD', async t => {
  const {serve} = await import('./serve.mjs');
  const {dir, staticDir, uploadDir} = roots(t);
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'alice', keys], {encoding: 'utf8'}).trim();
  const auth = {Authorization: `Bearer ${key}`};
  mkdirSync(join(staticDir, 'images'));
  writeFileSync(join(staticDir, 'images', 'tile.png'), bytes);
  writeFileSync(join(dir, 'private.txt'), 'Private');
  symlinkSync(join(dir, 'private.txt'), join(staticDir, 'alias.txt'));
  symlinkSync(dir, join(staticDir, 'outside'), 'dir');
  const base = await serve(t, 'gateway', undefined, {staticDir, uploadDir, keys});
  const send = (path, options) => fetch(base + path, options);
  const post = (body, type, headers = auth) => send('/files', {method: 'POST', body,
    headers: {...headers, ...(type && {'Content-Type': type})}});
  const staticPath = '/static/images/tile.png';
  assert.equal((await send(staticPath)).status, 401);
  assert.equal((await post(bytes, binary, {})).status, 401);
  assert.equal((await post('{"size":8}', 'hum/upload')).status, 415);
  assert.deepEqual(readdirSync(uploadDir), []);

  const payload = Buffer.concat([bytes, Buffer.from('\r\n--HumX-ish\r\n--HumX--not-a-delimiter'), bytes]);
  const envelope = Buffer.concat([Buffer.from('--HumX\r\nContent-Disposition: form-data; name="file"; filename="tile.png"\r\nContent-Type: image/png\r\n\r\n'), payload, Buffer.from('\r\n--HumX--\r\n')]);
  const ids = new Set();
  for (const [body, type, expected, name] of [[bytes, binary, bytes, ''], [envelope, `${multipart}; boundary="HumX"`, payload, 'tile.png'], [Buffer.alloc(0), binary, Buffer.alloc(0), '']]) {
    const response = await post(body, type);
    assert.equal(response.status, 201);
    const receipt = await response.json();
    assert.match(receipt.id, /^[0-9a-f]{32}$/);
    assert.equal(receipt.name, name);
    assert.equal(receipt.size, expected.length);
    assert.equal(receipt.content_type, name ? 'image/png' : binary);
    assert.ok(!ids.has(receipt.id)); ids.add(receipt.id);
    const path = '/files/' + receipt.id;
    assert.equal((await send(path)).status, 401);
    for (const method of ['HEAD', 'GET']) {
      const res = await send(path, {method, headers: auth});
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Content-Type'), binary);
      assert.match(res.headers.get('Content-Disposition'), /^attachment\b/);
      assert.equal(res.headers.get('Content-Length'), String(expected.length));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : expected);
    }
  }
  assert.equal((await post(Buffer.alloc(1024 * 1024 + 1), binary)).status, 413);
  assert.equal((await send('/missing', {method: 'POST', body: bytes, headers: {...auth, 'Content-Type': binary}})).status, 404);
  assert.equal(readdirSync(uploadDir).length, ids.size);
  for (const method of ['GET', 'HEAD']) {
    const res = await send(staticPath, {method, headers: auth});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'image/png');
    assert.equal(res.headers.get('Content-Length'), String(bytes.length));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes);
  }
  for (const path of ['/static/alias.txt', '/static/outside/private.txt', '/static/%2e%2e%2fprivate.txt', '/static/.env', '/files/private.txt']) {
    assert.equal((await send(path, {headers: auth})).status, 404);
  }
});
