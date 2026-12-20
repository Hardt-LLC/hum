import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { testClient } from '../host/testing.mjs';

const pkg = 'examples/fieldnotes', posts = '/api/posts';
const as = token => ({headers: {Authorization: `Bearer ${token}`}});
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-fieldnotes-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
async function keyed(t) {
  const keys = join(directory(t), 'keys');
  const issue = user => as(execFileSync('./hum', ['key', user, keys], {encoding: 'utf8'}).trim());
  const alice = issue('alice'), bob = issue('bob');
  return {app: await testClient(t, {pkg, keys}), alice, bob};
}
async function value(response, status = 200) {
  assert.equal(response.status, status);
  return response.json();
}

test('without authentication the reading room opens, but nobody can create or publish', async t => {
  const app = await testClient(t, {pkg});
  const index = await value(await app.request(posts));
  assert.ok(index.posts.length > 0);
  const id = index.posts[0].id;
  assert.equal((await app.request(`/posts/${id}`)).status, 200);
  assert.equal((await app.request('/api/drafts')).status, 401);
  const desk = await app.request('/write');
  assert.equal(desk.status, 401);
  const notice = await desk.text();
  assert.match(notice, /HUM_ACCOUNTS/);
  assert.doesNotMatch(notice, /href="\/_hum\/session"/);
  for (const r of [await app.form('/posts', {title: 'One', body: 'Two'}),
    await app.json('POST', posts, {title: 'One', body: 'Two'}),
    await app.json('PATCH', `${posts}/${id}`, {title: 'One', body: 'Two', revision: 1}),
    await app.json('POST', `${posts}/${id}/publish`, {revision: 1})]) assert.equal(r.status, 401);
});

test('a private draft stays off the press until an authorized revision is published', async t => {
  const {app, alice, bob} = await keyed(t);
  const title = 'Soundings <at dusk>', body = 'A literal 80%_! mark & a line break.\nThe second line.';
  for (const extra of [{author: 'bob'}, {status: 'published'}, {revision: 55}]) {
    assert.equal((await app.json('POST', posts, {title, body, ...extra}, alice)).status, 422);
  }
  const badForm = await app.form('/posts', {title, body: ' '}, alice);
  assert.equal(badForm.status, 422);
  assert.match(await badForm.text(), /Soundings &lt;at dusk&gt;/);
  const saved = await app.form('/posts', {title, body}, alice);
  assert.equal(saved.status, 303);
  const path = saved.headers.get('location');
  assert.match(path, /^\/posts\/[1-9]\d*$/);
  const api = '/api' + path, id = Number(path.split('/').at(-1));
  const original = {id, title, body, author: 'alice', status: 'draft', revision: 1};
  assert.deepEqual(await value(await app.request(api, alice)), original);
  assert.equal((await value(await app.request('/api/drafts', alice))).posts[0].id, id);
  const forged = {headers: {...bob.headers, 'X-Hum-Roles': 'moderator', 'X-Hum-User': 'alice'}};
  assert.deepEqual((await value(await app.request('/api/drafts?q=Soundings', forged))).posts, []);
  assert.deepEqual((await value(await app.request(posts + '?q=Soundings', alice))).posts, []);
  for (const route of [api, path, path + '/edit']) {
    const res = await app.request(route, forged);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes('Soundings'));
  }
  assert.equal((await app.json('PATCH', api, {title, body: 'Changed', revision: 1}, forged)).status, 404);
  assert.equal((await app.json('POST', api + '/publish', {revision: 1}, forged)).status, 404);
  assert.deepEqual(await value(await app.request(api, alice)), original);
  for (const revision of [0, '1', 1.5, 2147483648]) {
    assert.equal((await app.json('POST', api + '/publish', {revision}, alice)).status, 422);
  }
  const edits = ['First reading', 'Second reading'].map(title => app.json('PATCH', api, {title, body, revision: 1}, alice));
  const results = await Promise.all(edits);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const current = await value(results.find(r => r.status === 200));
  assert.equal(current.revision, 2);
  assert.equal((await app.json('POST', api + '/publish', {revision: 1}, alice)).status, 409);
  const stale = await app.form(path + '/edit', {title, body: 'Unsaved <copy>', revision: '1'}, alice);
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /Unsaved &lt;copy&gt;/);
  assert.deepEqual(await value(await app.request(api, alice)), current);
  const printed = await app.form(path + '/publish', {revision: '2'}, alice);
  assert.equal(printed.status, 303);
  assert.equal(printed.headers.get('location'), path);
  assert.deepEqual(await value(await app.request(api, bob)), {...current, revision: 3, status: 'published'});
  assert.deepEqual((await value(await app.request('/api/drafts', alice))).posts, []);
  assert.equal((await app.json('POST', api + '/publish', {revision: 3}, alice)).status, 409);
  assert.equal((await app.json('PATCH', api, {title, body, revision: 3}, alice)).status, 409);
  assert.equal((await app.json('PATCH', api, {title, body, revision: 3}, bob)).status, 403);
  const article = await app.request(path, bob);
  assert.match(await article.text(), /mark &amp; a line break/);
});

test('PostgreSQL conflict returns the losing form, not raw JSON or a replay', {skip: !process.env.HUM_TEST_FIELDNOTES}, async t => {
  const database = process.env.HUM_TEST_FIELDNOTES;
  const {Client} = await import('pg');
  const admin = new Client({connectionString:database});
  await admin.connect();
  let ours = false;
  t.after(async () => {
    try { if (ours) await admin.query('DROP TABLE IF EXISTS public.fieldnotes_posts, public.fieldnotes_sequence, public.hum_migrations'); }
    finally { await admin.end(); }
  });
  assert.equal((await admin.query("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace LIMIT 1")).rowCount, 0,
    'HUM_TEST_FIELDNOTES needs a dedicated, empty database');
  ours = true;
  const keys = join(directory(t), 'keys');
  const alice = as(execFileSync('./hum', ['key', 'alice', keys], {encoding:'utf8'}).trim());
  const app = await testClient(t, {pkg, keys, database, writers:2});
  const draft = await value(await app.json('POST', posts, {title:'Coast', body:'Original'}, alice), 201);
  const path = `/posts/${draft.id}`;
  await admin.query('BEGIN');
  let writes;
  try {
    await admin.query('SELECT id FROM fieldnotes_posts WHERE id=$1 FOR UPDATE', [draft.id]);
    writes = ['One', 'Two'].map(text => app.form(path + '/edit', {title:'Coast', body:`<${text}>`, revision:'1'}, alice));
    const deadline = Date.now() + 3500;
    for (;;) {
      const result = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
        AND application_name='hum' AND wait_event_type='Lock' AND query LIKE 'UPDATE fieldnotes_posts SET title%'`);
      if (result.rows[0].n === 2) break;
      assert.ok(Date.now() < deadline, 'expected both writers to be blocked on the draft');
      await admin.query('SELECT pg_stat_clear_snapshot()');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally { await admin.query('ROLLBACK'); }
  const responses = await Promise.all(writes);
  assert.deepEqual(responses.map(r => r.status).sort(), [303,409]);
  const rejected = responses.findIndex(r => r.status === 409);
  assert.match(responses[rejected].headers.get('content-type'), /text\/html/);
  assert.match(await responses[rejected].text(), rejected ? /&lt;Two&gt;/ : /&lt;One&gt;/);
  const current = await value(await app.request('/api' + path, alice));
  assert.equal(current.body, rejected ? '<One>' : '<Two>');
  assert.equal(current.revision, 2);
});

test('search treats wildcards and the escape character as text and keeps the cursor inside the search', async t => {
  const {app, alice} = await keyed(t);
  const titles = ['Literal %', 'Literal _', 'Literal !', 'Literal !%_', 'Literal plain'];
  const matches = [];
  for (const title of titles) {
    const row = await value(await app.json('POST', posts, {title, body: 'Observations by the water.'}, alice), 201);
    const published = await value(await app.json('POST', `${posts}/${row.id}/publish`, {revision: 1}, alice));
    assert.equal(published.status, 'published');
    matches.push(row.id);
  }
  for (const [term, indexes] of [['%', [3, 0]], ['_', [3, 1]], ['!', [3, 2]], ['!%_', [3]], ["' OR 1=1", []]]) {
    const result = await value(await app.request(posts + '?' + new URLSearchParams({q: term}), alice));
    assert.deepEqual(result.posts.map(p => p.id), indexes.map(i => matches[i]));
  }
  const escaped = await app.request('/?q=%3Cem%3E', alice);
  assert.equal(escaped.status, 200);
  assert.match(await escaped.text(), /value="&lt;em&gt;"/);
  for (const bad of ['q=a&q=b', 'before=0', 'before=01', 'unknown=1']) {
    assert.equal((await app.request(`${posts}?${bad}`, alice)).status, 400);
  }
  const older = await value(await app.request(`${posts}?q=literal&before=${matches[2]}`, alice));
  assert.deepEqual(older.posts.map(p => p.id), [matches[1], matches[0]]);
  assert.equal(older.next_before, null);

  // The lookahead row belongs on the next page, not in both pages or in neither.
  const ids = [];
  for (let i = 0; i < 13; i++) {
    const row = await value(await app.json('POST', posts, {title: `Margin ${i}`, body: 'An unprinted observation.'}, alice), 201);
    ids.unshift(row.id);
  }
  const start = await value(await app.request('/api/drafts?q=margin', alice));
  assert.deepEqual(start.posts.map(p => p.id), ids.slice(0, 12));
  assert.equal(start.next_before, ids[11]);
  const next = await value(await app.request(`/api/drafts?q=margin&before=${start.next_before}`, alice));
  assert.deepEqual(next.posts.map(p => p.id), [ids[12]]);
  assert.equal(next.next_before, null);
});

test('the final revision is reserved for publication and never wraps after restart', async t => {
  const dir = directory(t), keys = join(dir, 'keys'), database = join(dir, 'journal.sqlite');
  const alice = as(execFileSync('./hum', ['key', 'alice', keys], {encoding: 'utf8'}).trim());
  let id;
  await t.test('save a private draft to disk', async t => {
    const app = await testClient(t, {pkg, keys, database});
    const draft = await value(await app.json('POST', posts, {title: 'Last impression', body: 'Ready for the press.'}, alice), 201);
    id = draft.id;
  });
  // Place the journal just below its signed SQL integer limit without billions of edits.
  const db = new DatabaseSync(database);
  try { db.prepare('UPDATE fieldnotes_posts SET revision = 2147483646 WHERE id = ?').run(id); }
  finally { db.close(); }
  const app = await testClient(t, {pkg, keys, database}), path = `${posts}/${id}`;
  const row = await value(await app.request(path, alice));
  assert.equal(row.revision, 2147483646);
  assert.equal((await app.json('PATCH', path, {title: 'Another edit', body: row.body, revision: row.revision}, alice)).status, 409);
  assert.deepEqual(await value(await app.json('POST', path + '/publish', {revision: row.revision}, alice)),
    {...row, status: 'published', revision: 2147483647});
  assert.equal((await app.json('POST', path + '/publish', {revision: 2147483647}, alice)).status, 409);
});
test('a moderator mapped by the identity provider can review and publish another writer’s draft', async t => {
  const {privateKey, publicKey} = await generateKeyPair('ES256');
  const jwks = JSON.stringify({keys: [{...await exportJWK(publicKey), alg: 'ES256', kid: 'test', use: 'sig'}]});
  const server = createServer((_, res) => res.writeHead(200, {'Content-Type': 'application/json'}).end(jwks));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const issuer = `http://127.0.0.1:${server.address().port}`, audience = 'urn:fieldnotes:test';
  const identity = join(directory(t), 'identity.json');
  writeFileSync(identity, JSON.stringify({issuer, jwksUri: issuer + '/keys', algorithm: 'ES256', allowLoopbackHttp: true, audience,
    accounts: [{subject: 'writer', user: 'alice', roles: []}, {subject: 'editor', user: 'mira', roles: ['moderator']}]}));
  const token = async sub => as(await new SignJWT({sub, iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300})
    .setProtectedHeader({alg: 'ES256', typ: 'at+jwt', kid: 'test'}).sign(privateKey));
  const app = await testClient(t, {pkg, identity}), alice = await token('writer'), moderator = await token('editor');
  const row = await value(await app.json('POST', posts, {title: 'An old map', body: 'North is missing.'}, alice), 201);
  const path = `${posts}/${row.id}`;
  assert.deepEqual(await value(await app.request(path, moderator)), row);
  assert.equal((await value(await app.request('/api/drafts', moderator))).posts[0].id, row.id);
  const revised = await value(await app.json('PATCH', path, {title: 'A folded map', body: row.body, revision: 1}, moderator));
  const printed = await value(await app.json('POST', path + '/publish', {revision: 2}, moderator));
  assert.deepEqual(printed, {...revised, revision: 3, status: 'published', author: 'alice'});
});
