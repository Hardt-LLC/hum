import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

const pkg = existsSync(new URL('../host/new.mjs', import.meta.url)) ? 'examples/relay' : 'app';
// Generated apps install optional adapters under host/, not the project root.
const WebSocket = createRequire(new URL('../host/streams.mjs', import.meta.url))('ws');
const event = (ws, name) => once(ws, name, {signal: AbortSignal.timeout(5000)});
const draft = (body, kind = 'Note', n = 1) => ({kind, body, tag: n.toString(16).padStart(32, '0')});
const post = (app, value) => app.request('/socket', {method: 'POST', headers: {'Content-Type': 'text/plain'}, body: JSON.stringify(value)});
const history = async app => {
  const response = await app.request('/history');
  assert.equal(response.status, 200);
  return response.json();
};
async function connect(t, origin) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/socket', {origin});
  t.after(() => ws.terminate());
  await event(ws, 'open');
  return ws;
}

test('two subscribers see only accepted notes, with server-issued sequence numbers', async t => {
  const app = await testClient(t, {pkg});
  const a = await connect(t, app.origin), b = await connect(t, app.origin);
  const entry = {id: 1, kind: 'Decision', body: 'Ship <mark> & monitor.\nNext: café.'};
  const sent = draft(entry.body, entry.kind);
  const both = Promise.all([event(a, 'message'), event(b, 'message')]);
  a.send(JSON.stringify(sent));
  for (const [frame] of await both) assert.deepEqual(JSON.parse(frame), {tag: sent.tag, entry});
  assert.deepEqual(await history(app), [entry]);
  const html = await (await app.request('/')).text();
  assert.match(html, /Ship &lt;mark&gt; &amp; monitor/);
  assert.doesNotMatch(html, /<mark>|<script\b/);

  const deliveries = [];
  b.on('message', frame => deliveries.push(JSON.parse(frame).entry));
  const replay = await connect(t, app.origin);
  const duplicate = event(replay, 'close');
  replay.send(JSON.stringify(sent));
  assert.equal((await duplicate)[0], 1008);
  const rejected = event(a, 'close');
  a.send(JSON.stringify({...draft('Pretend this is signed'), author: 'moderator'}));
  assert.equal((await rejected)[0], 1008);
  for (const invalid of [draft('  \n'), draft('é'.repeat(161)), draft('No such type', 'Admin'),
    draft('Two\u0007parts'), {...draft('Forged ID'), id: 55}]) assert.equal((await post(app, invalid)).status, 422);
  const next = event(b, 'message');
  const boundary = 'é'.repeat(160);
  b.send(JSON.stringify(draft(boundary, 'Note', 2)));
  await next;
  const accepted = {id: 2, kind: 'Note', body: boundary};
  assert.deepEqual(deliveries, [accepted]);
  assert.deepEqual(await history(app), [entry, accepted]);
});

test('HTTP-only participants receive the committed entry and their correlation tag over SSE', async t => {
  const app = await testClient(t, {pkg});
  const stop = new AbortController();
  t.after(() => stop.abort());
  const feed = await fetch(app.origin + '/events', {signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)])});
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /^text\/event-stream\b/);
  const sent = draft('No upgrade needed');
  assert.equal((await post(app, sent)).status, 204);
  const reader = feed.body.pipeThrough(new TextDecoderStream()).getReader();
  let wire = '';
  while (!wire.includes('data: ') || !wire.endsWith('\n\n')) {
    const {value, done} = await reader.read();
    assert.ok(!done, 'expected a publication before EOF');
    wire += value;
  }
  const entry = {id: 1, kind: 'Note', body: sent.body};
  assert.deepEqual(JSON.parse(wire.split('data: ')[1]), {tag: sent.tag, entry});
  assert.deepEqual(await history(app), [entry]);
});

test('only the newest 24 entries survive a restart; their numbers do not reset', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-relay-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const options = {pkg, database: join(dir, 'room.sqlite')};
  await t.test('fill one room', async t => {
    const app = await testClient(t, options);
    for (let i = 1; i <= 26; i++) assert.equal((await post(app, draft(`Update ${i}`, 'Note', i))).status, 204);
  });
  const app = await testClient(t, options);
  assert.deepEqual(await history(app), Array.from({length: 24}, (_, i) => ({id: i + 3, kind: 'Note', body: `Update ${i + 3}`})));
  const replay = draft('Update 3', 'Note', 3);
  assert.equal((await post(app, replay)).status, 204);
  assert.equal((await post(app, {...replay, kind:'Decision'})).status, 409);
  assert.equal((await post(app, draft('After restart'))).status, 204); // Tag 1 has left the retained window.
  const retained = await history(app);
  assert.equal(retained[0].id, 4);
  assert.deepEqual(retained.at(-1), {id: 27, kind: 'Note', body: 'After restart'});
});
