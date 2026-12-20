import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createFiles } from '../host/files.mjs';

const binary = 'application/octet-stream';
const options = {endpoint:'https://s3.us-east-1.amazonaws.com', bucket:'hum-test', region:'us-east-1',
  accessKeyId:'hum-test', secretAccessKey:'private-test-secret'};
const read = (files, data) => files.read(Object.assign(Readable.from([data]), {headers:{'content-type':binary}}), binary);
function config(t, settings = options) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-s3-')), s3 = join(dir, 'private.json');
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  writeFileSync(s3, JSON.stringify(settings), {mode:0o600});
  return {dir, s3};
}
async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('S3 credentials cannot become static assets, be shared through links, or coexist with a local upload store', t => {
  const {s3, dir} = config(t);
  assert.throws(() => createFiles({s3, staticDir:dir}));
  assert.throws(() => createFiles({s3, uploadDir:dir}));
  chmodSync(s3, 0o644);
  assert.throws(() => createFiles({s3}));
  chmodSync(s3, 0o600);
  if (process.platform === 'darwin') {
    execFileSync('/bin/chmod', ['+a', 'everyone allow read', s3]);
    assert.throws(() => createFiles({s3}), {status:503});
    execFileSync('/bin/chmod', ['-N', s3]);
  }
  const alias = join(dir, 'alias'); symlinkSync(s3, alias);
  assert.throws(() => createFiles({s3:alias}));
  assert.throws(() => createFiles({s3, css:alias}));
  assert.throws(() => createFiles({s3, pageScript:s3}));
  linkSync(s3, join(dir, 'second'));
  assert.throws(() => createFiles({s3}));
});

test('invalid endpoints, bucket names, credential sources and malformed JSON fail closed without logging values', t => {
  const {s3} = config(t);
  for (const changes of [
    ...['http://s3.example', 'http://127.0.0.1.example', 'https://user:private-test-secret@s3.example',
      'https://s3.example/path', 'https://s3.example/../', 'https://s3.example?redirect=x', 'https://s3.example/#frag',
      'https://s3.example:0', 'http://2130706433', 'file:///tmp/'].map(endpoint => ({endpoint})),
    {bucket:'../data'}, {bucket:'127.0.0.1'}, {region:'bad/region'}, {accessKeyId:undefined}, {secretAccessKey:''},
    {endpoint:undefined}, {sessionToken:'bad\r\nvalue'}, {profile:'ambient'},
  ]) {
    writeFileSync(s3, JSON.stringify({...options, ...changes}));
    assert.throws(() => createFiles({s3}), e => e.status === 503 && !e.message.includes(options.secretAccessKey));
  }
  writeFileSync(s3, '{"secretAccessKey":"private-test-secret"');
  assert.throws(() => createFiles({s3}), e => e.status === 503 && !e.message.includes(options.secretAccessKey));
});

test('unexpected upstream responses never redirect a signed request or expose remote text, oversized bytes or unchecked PNGs', async t => {
  let status = 307, headers, body = '', redirected = false;
  const trap = await listen(t, (_req, res) => { redirected = true; res.end(); });
  const endpoint = await listen(t, (req, res) => { req.resume(); res.writeHead(status, headers).end(body); });
  const {s3} = config(t, {...options, endpoint});
  const files = createFiles({s3}), upload = await read(files, Buffer.from('a'));
  headers = {Location:trap}; body = 'sensitive service diagnostics';
  await assert.rejects(files.save(upload), e => e.status === 503 && !e.message.includes('sensitive'));
  assert.equal(redirected, false);
  status = 200; body = ''; headers = {'Content-Length':'0'};
  await assert.rejects(files.save(upload), {status:503}); // A web page is not an object-store acknowledgment.
  headers = {'Content-Length':1048577, 'Content-Type':binary};
  await assert.rejects(files.download({method:'HEAD'}, null, upload.id), {status:503});
  body = '<svg/>'; headers = {'Content-Length':6, 'Content-Type':'image/png'};
  await assert.rejects(files.download({method:'HEAD'}, null, upload.id, true), {status:404});
  headers = {'Content-Length':6, 'Content-Type':binary};
  await assert.rejects(files.download({method:'GET'}, null, upload.id, true), {status:404});
  await assert.rejects(files.download({method:'GET'}, null, '../other'), {status:404});
});

test('a protocol switch ends the upload instead of parking a writer indefinitely', {timeout:3000}, async t => {
  const endpoint = await listen(t, (req, res) => {
    req.resume();
    res.writeHead(101, {Connection:'Upgrade', Upgrade:'websocket'}).flushHeaders();
  });
  const {s3} = config(t, {...options, endpoint});
  const files = createFiles({s3});
  await assert.rejects(files.save(await read(files, Buffer.from('data'))), {status:503});
});

// An actual S3 service validates signatures, authentication and conditional writes.
// A fresh filesystem and credentials are destroyed after each run. No cloud accounts.
const gateway = process.env.HUM_TEST_S3_GATEWAY;
test('a stalled object body releases the request without sending partial bytes to the caller',
  {skip:!gateway && 'enable the S3 integration tests', timeout:10000}, async t => {
    const endpoint = await listen(t, (_req, res) => {
      res.writeHead(200, {'Content-Length':2, 'Content-Type':binary}); res.write('a');
    });
    const {s3} = config(t, {...options, endpoint});
    await assert.rejects(createFiles({s3}).download({method:'GET'}, null, 'a'.repeat(32)), {status:503});
  });
test('private S3 objects survive host restarts and are conditionally created across hosts and media types',
  {skip:!gateway && 'set HUM_TEST_S3_GATEWAY to a local VersityGW executable'}, async t => {
    const {dir, s3} = config(t), storage = join(dir, 'storage'); mkdirSync(storage);
    const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const host = `127.0.0.1:${reserve.address().port}`, endpoint = 'http://' + host;
    await new Promise(resolve => reserve.close(resolve));
    const credentials = {accessKeyId:randomBytes(10).toString('hex'), secretAccessKey:randomBytes(24).toString('hex')};
    writeFileSync(s3, JSON.stringify({...options, endpoint, ...credentials}));
    const child = spawn(gateway, ['--port', host, 'posix', storage], {stdio:'ignore', env:{PATH:process.env.PATH,
      ROOT_ACCESS_KEY:credentials.accessKeyId, ROOT_SECRET_KEY:credentials.secretAccessKey}});
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    await once(child, 'spawn');
    const {default:aws4} = await import('aws4');
    const path = '/' + options.bucket;
    const {headers} = aws4.sign({method:'PUT', host, path, service:'s3', region:'us-east-1', headers:{'Content-Length':'0'}}, credentials);
    let created;
    for (let attempt = 0; attempt < 60; attempt++) {
      try { created = await fetch(endpoint + path, {method:'PUT', headers, redirect:'error', signal:AbortSignal.timeout(1000)}); break; }
      catch (e) { if (e.cause?.code !== 'ECONNREFUSED' || child.exitCode !== null) throw e; await delay(50); }
    }
    assert.equal(created?.status, 200, 'could not create a disposable private test bucket');
    let files = createFiles({s3});
    const data = Buffer.from([0, 255, 128, 13, 10]);
    const blob = await read(files, data);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg5hAAAAAtABzbsXWVAAAAAElFTkSuQmCC', 'base64');
    const image = await read(files, png), empty = await read(files, Buffer.alloc(0));
    await files.save(blob); await files.save(image, true); await files.save(empty);
    files = createFiles({s3});
    await assert.rejects(files.save({...image, id:blob.id}, true), {status:409});
    await assert.rejects(files.save({...blob, id:image.id}), {status:409});
    const racing = await read(files, data), peer = createFiles({s3});
    const results = await Promise.allSettled([files.save(racing), peer.save({...image, id:racing.id}, true)]);
    assert.deepEqual(results.map(result => result.reason?.status ?? 201).sort(), [201, 409]);
    const anonymous = await fetch(`${endpoint}${path}/hum/${blob.id}`);
    assert.equal(anonymous.status, 403);
    const base = await listen(t, async (req, res) => {
      const [, mode, id] = req.url.split('/');
      try { await files.download(req, res, id, mode === 'inline'); } catch (e) { res.writeHead(e.status ?? 500).end(); }
    });
    for (const [mode, id, expected, mime, disposition] of [['binary',blob.id,data,binary,'attachment'], ['binary',empty.id,Buffer.alloc(0),binary,'attachment'],
      ['inline',image.id,png,'image/png','inline'], ['binary',image.id,png,binary,'attachment']]) {
      for (const method of ['HEAD','GET']) {
        const res = await fetch(`${base}/${mode}/${id}`, {method});
        assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), mime);
        assert.equal(res.headers.get('content-length'), String(expected.length));
        assert.equal(res.headers.get('content-disposition'), disposition); assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : expected);
      }
    }
    assert.equal((await fetch(`${base}/inline/${blob.id}`)).status, 404);
    assert.equal((await fetch(`${base}/binary/${'0'.repeat(32)}`)).status, 404);
  });
