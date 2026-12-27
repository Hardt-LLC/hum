import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { exportApp } from '../host/export.mjs';
import { testClient } from '../host/testing.mjs';

const json = 'application/json';
const post = body => ({method: 'POST', headers: {'Content-Type': json}, body: JSON.stringify(body)});

async function board(t) {
  return (await testClient(t, {pkg: 'examples/server'})).request;
}

test('a clean server starter inspects the staged worker before any binary is published', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-candidate-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cwd = join(dir, 'new board');
  execFileSync('./hum', ['new', '--hosted', '--server', cwd]);
  for (const [example, mode] of [['server', 'http'], ['counter', 'live']]) {
    const binary = resolve(`.hum/bin/examples/${example}/${example}`);
    assert.equal(execFileSync(process.execPath, ['host/inspect.mjs', 'app', binary], {cwd, encoding: 'utf8'}), mode);
  }
});

test('browser export rejects a server rather than publishing a broken app', async () => {
  await assert.rejects(exportApp('examples/server'), /HTTP applications need a server/);
});

test('HTML, forms and JSON use one shared application, not document sessions', async t => {
  const request = await board(t);
  const title = 'Ship <b>Hum</b> & 100% — 雪';
  const created = await request('/api/tasks', post({title}));
  assert.equal(created.status, 201);
  assert.match(created.headers.get('content-type'), /^application\/json/);
  const task = await created.json();
  assert.deepEqual(task, {id: 3, title, done: false});
  const one = `/api/tasks/${task.id}`;
  assert.deepEqual(await (await request(one + '?id=1')).json(), task);
  const page = await request('/');
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/);
  const html = await page.text();
  assert.match(html, /Ship &lt;b&gt;Hum&lt;\/b&gt; &amp; 100% — 雪/);
  assert.doesNotMatch(html, /<script|data-hum-session/);
  const update = await request(one, {...post({done: true}), method: 'PATCH'});
  assert.deepEqual(await update.json(), {...task, done: true});
  const filtered = await (await request('/api/tasks?state=open')).json();
  assert.ok(filtered.length && filtered.every(item => !item.done && item.id !== task.id));
  // With uploads disabled, a media type alone does not turn an empty DELETE into a file.
  const removed = await request(one, {method: 'DELETE', headers: {'Content-Type': 'application/octet-stream'}});
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), '');
  assert.equal((await request(one)).status, 404);
  const defaults = {method: 'DELETE', headers: {'Content-Type': 'application/json'}};
  assert.equal((await request(one, {...defaults, body: '{'})).status, 400);
  assert.equal((await request(one, defaults)).status, 404);
  const form = await request('/tasks', {method: 'POST', body: new URLSearchParams({title: 'Read A+B & C'})});
  assert.equal(form.status, 303);
  assert.equal(form.headers.get('location'), '/');
  assert.equal((await (await request('/api/tasks')).json()).at(-1).title, 'Read A+B & C');
});

test('HTTP semantics distinguish paths, methods, malformed inputs and size limits', async t => {
  const request = await board(t);
  const before = await (await request('/api/tasks')).json();
  const head = await request('/api/tasks', {method: 'HEAD', headers: {'Content-Type': json}});
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /^application\/json/);
  assert.equal(await head.text(), '');
  const options = await request('/api/tasks/1', {method: 'OPTIONS'});
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('allow'), 'GET, HEAD, PATCH, DELETE, OPTIONS');
  const wrong = await request('/api/tasks/1', post({title: 'not allowed'}));
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), options.headers.get('allow'));
  const unsupported = await request('/api/tasks/1', {method: 'COPY'});
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get('allow'), options.headers.get('allow'));
  assert.equal((await request('/missing', {method: 'COPY'})).status, 404);
  const body = raw => ({method: 'POST', headers: {'Content-Type': json}, body: raw});
  for (const [path, init, status] of [
    ['/unknown', {}, 404], ['/api/tasks/%2F', {}, 400], ['/api/tasks/%00', {}, 400],
    ['/api/tasks/%ff', {}, 400], ['/api/tasks?state=open&state=done', {}, 400],
    ['/api/tasks/01', {}, 400], ['/api/tasks', body('{'), 400],
    ['/api/tasks', body('{"title":"first","ti\\u0074le":"second"}'), 400],
    ['/api/tasks', body(new Uint8Array([255])), 400], ['/api/tasks', body('x'.repeat(65537)), 413],
    ['/api/tasks', {...post({title: 'no'}), headers: {'Content-Type': 'image/png'}}, 415],
    ['/api/tasks', post({title: '  '}), 422], ['/api/tasks', post({title: 23}), 422],
    ['/api/tasks', post({title: '𐐷'.repeat(101)}), 422],
    ['/api/tasks', post({title: 'No extra fields', done: true}), 422],
    ['/api/tasks/1', {...post({done: 'true'}), method: 'PATCH'}, 422],
    ['/tasks/1', {method: 'POST', body: new URLSearchParams('done=false&done=true')}, 422],
    ['/tasks', {method: 'POST', body: new URLSearchParams('title=test&extra=1')}, 422],
    ['/api/tasks', {...post({title: 'no'}), headers: {Origin: 'https://elsewhere.test', 'Content-Type': json}}, 403],
    ['/tasks', {method: 'POST', body: new URLSearchParams('title=a&title=b')}, 422],
    ['/' + 'a'.repeat(4096), {}, 414],
  ]) {
    const response = await request(path, init);
    assert.equal(response.status, status, `${init.method ?? 'GET'} ${path.slice(0, 40)}: ${await response.text()}`);
  }
  assert.deepEqual(await (await request('/api/tasks')).json(), before);
});

test('test clients isolate boards, preserve form duplicates and never rewrite a mutation target', async t => {
  const a = await testClient(t, {pkg: 'examples/server'});
  const b = await testClient(t, {pkg: 'examples/server'});
  const repeated = await a.form('/tasks', [['title', 'one'], ['title', 'two']]);
  assert.equal(repeated.status, 422);
  const title = 'A+B & %26';
  const saved = await a.form('/tasks', {title});
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get('location'), '/');
  assert.equal((await b.request('/api/tasks/3')).status, 404);
  for (const path of ['//example.org', 'https://example.org/', '/ignored/%2E./api/tasks/3', '/api/tasks/3#anchor', '/\\other']) {
    await assert.rejects(a.request(path, {method: 'DELETE'}), /local request target/);
  }
  const updated = await a.json('PATCH', '/api/tasks/3', {done: true});
  assert.deepEqual(await updated.json(), {id: 3, title, done: true});
});

test('buffered and streamed bodies apply the byte limit before decoding split UTF-8', async t => {
  const request = await board(t);
  const payload = Buffer.from('{"title":"雪%09"}');
  const limit = Buffer.concat([payload, Buffer.alloc(65536 - payload.length, 32)]);
  for (const bytes of [limit, Buffer.concat([limit, Buffer.of(32)])]) {
    const split = bytes.indexOf(0xe9) + 1;
    const stream = new ReadableStream({start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    }});
    for (const body of [bytes, stream]) {
      const response = await request('/api/tasks', {method:'POST', headers:{'Content-Type':json}, body, duplex:'half'});
      assert.equal(response.status, bytes === limit ? 201 : 413);
      if (bytes === limit) assert.equal((await response.json()).title, '雪%09');
    }
  }
});

test('concurrent request bodies stay paired with their own replies', async t => {
  const request = await board(t);
  const titles = Array.from({length: 12}, (_, i) => `Task ${i} %09 \t %0A \n line`);
  const results = await Promise.all(titles.map(async title => {
    const response = await request('/api/tasks', post({title}));
    assert.equal(response.status, 201);
    return response.json();
  }));
  assert.deepEqual(results.map(x => x.title), titles);
  assert.equal(new Set(results.map(x => x.id)).size, titles.length);
  const tasks = await (await request('/api/tasks')).json();
  for (const result of results) assert.deepEqual(tasks.find(task => task.id === result.id), result);
});
