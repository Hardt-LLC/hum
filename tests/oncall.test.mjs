import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

const pkg = existsSync(new URL('../host/new.mjs', import.meta.url)) ? 'examples/oncall' : 'app';
const api = '/api/incidents';
const draft = {title:'Latency on checkout', service:'Payments'};
async function json(response, status = 200) {
  if (response.status !== status) assert.fail(`Expected ${status}, received ${response.status}: ${await response.text()}`);
  return response.json();
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-oncall-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}

test('opening an incident validates both sources before reserving a number', async t => {
  const app = await testClient(t, {pkg});
  const res = await app.form('/incidents', {service:'Edge <East>', title:'  '});
  assert.equal(res.status, 422);
  const html = await res.text();
  assert.match(html, /role="alert"/);
  assert.match(html, /value="Edge &lt;East&gt;"/);
  assert.match(html, /aria-invalid="true"/);
  const invalid = [{...draft, actor:'someone'}, {...draft, service:'a'.repeat(49)}, {...draft, title:'Disk\nfull'}, {...draft, title:123}];
  for (const body of invalid) assert.equal((await app.json('POST', api, body)).status, 422);
  assert.equal((await app.form(api, draft)).status, 415);
  assert.deepEqual((await json(await app.request(api))).summary, {open:0, acknowledged:0, resolved:0});
  const first = await json(await app.json('POST', api, {...draft, service:'  Payments  '}), 201);
  assert.deepEqual(first, {id:1, ...draft, revision:1, status:'open'});
  const spec = (await json(await app.request('/openapi.json'))).paths;
  const schema = value => value.content['application/json'].schema;
  assert.deepEqual(schema(spec[api].post.requestBody).required.sort(), ['service','title']);
  assert.deepEqual(Object.keys(schema(spec[api].post.responses['201']).properties).sort(), Object.keys(first).sort());
  const advance = spec[api + '/{id}/transition'].post;
  assert.deepEqual(Object.keys(advance.requestBody.content), ['application/json']);
  assert.equal(schema(advance.requestBody).additionalProperties, false);
  assert.deepEqual(schema(advance.responses['409']).required, ['error']);
  assert.deepEqual(advance.parameters.map(p => [p.name, p.in, p.required, p.schema.minimum]), [['id', 'path', true, 1]]);
  const member = spec[api + '/{id}'].get;
  for (const operation of [spec[api].get, spec[api].post, member, advance]) {
    assert.deepEqual(schema(operation.responses['500']).required, ['error']);
  }
  assert.deepEqual(member.parameters, advance.parameters);
  const missing = await json(await app.request(`${api}/2`), 404);
  assert.deepEqual(missing, {error:'Incident not found.'});
  assert.ok(schema(member.responses['404']).required.includes('error'));
  const conflict = await json(await app.json('POST', `${api}/1/transition`, {action:'resolve', revision:1}), 409);
  assert.deepEqual(Object.keys(conflict), schema(advance.responses['409']).required);
  assert.equal(conflict.error, advance.responses['409'].description);
  const timeline = schema(member.responses['200']).properties.timeline.items;
  assert.ok(timeline.required.includes('actor'));
  assert.deepEqual(timeline.properties.actor.anyOf.map(s => s.type).sort(), ['null', 'string']);
  const queue = schema(spec[api].get.responses['200']);
  assert.ok(queue.required.includes('next_before'));
  assert.deepEqual(queue.properties.next_before.anyOf.map(s => s.type).sort(), ['integer', 'null']);
  for (const bad of ['0','01','2147483647','not-a-number']) {
    assert.equal((await app.json('POST', `${api}/${bad}/transition`, {})).status, 400);
  }
  assert.equal((await app.form(`${api}/1/transition`, {action:'acknowledge', revision:'1'})).status, 415);
  assert.equal((await app.json('POST', `${api}/1/transition`, {action:'acknowledge', revision:1, actor:'forged'})).status, 422);
  const deletion = await app.request(`${api}/1`, {method:'DELETE'});
  assert.equal(deletion.status, 405);
  assert.equal(deletion.headers.get('allow'), 'GET, HEAD, OPTIONS');
  const detail = await json(await app.request(`${api}/1`));
  assert.deepEqual(detail.incident, first);
  assert.equal(detail.timeline.length, 1);
});

test('one revision wins; filters, attribution and the timeline survive restart', async t => {
  const dir = directory(t), database = join(dir, 'incidents.sqlite'), keys = join(dir, 'keys');
  const token = execFileSync('./hum', ['key','night-shift',keys], {encoding:'utf8'}).trim();
  const operator = {headers:{Authorization:`Bearer ${token}`}};
  await t.test('shared board rejects stale and out-of-order writes', async t => {
    const app = await testClient(t, {pkg, database});
    const receipt = await app.form('/incidents', draft, {headers:{'X-Hum-User':'forged'}});
    assert.equal(receipt.status, 303);
    assert.equal(receipt.headers.get('location'), '/incidents/1');
    const move = (action, revision) => app.json('POST', api + '/1/transition', {action, revision});
    assert.equal((await move('resolve',1)).status, 409);
    assert.equal((await move('acknowledge','1')).status, 422);
    assert.equal((await move('ignore',1)).status, 422);
    const acknowledged = await json(await move('acknowledge',1));
    assert.equal(acknowledged.revision, 2);
    const stale = await app.form('/incidents/1/transition',{action:'acknowledge',revision:'1'});
    assert.equal(stale.status, 409);
    assert.match(stale.headers.get('content-type'), /text\/html/);
    assert.match(await stale.text(), /Review latest incident/);
    assert.equal((await move('resolve',1)).status, 409);
    assert.deepEqual((await json(await app.request(api + '?status=open'))).incidents, []);
    assert.deepEqual((await json(await app.request(api + '?status=acknowledged'))).incidents, [acknowledged]);
    for (const target of ['?status=other','?before=0','?status=open&status=resolved','?typo=open']) {
      assert.equal((await app.request(api + target)).status, 400);
    }
  });
  await t.test('verified identity is recorded, not taken from the payload', async t => {
    const app = await testClient(t, {pkg, database, keys});
    const who = await json(await app.json('POST', api, {title:'DNS timeouts',service:'Network'}, operator), 201);
    assert.equal(who.id, 2);
    assert.equal((await json(await app.request(api + '/2', operator))).timeline[0].actor, 'night-shift');
    assert.equal((await app.form('/incidents/1/transition', {action:'resolve', revision:'2'}, operator)).status, 303);
    assert.equal((await app.json('POST', api + '/1/transition', {action:'resolve',revision:3}, operator)).status, 409);
  });
  await t.test('new worker reads the full audit and the current queue', async t => {
    const app = await testClient(t, {pkg, database});
    const detail = await json(await app.request(api + '/1'));
    assert.equal(detail.incident.status, 'resolved');
    assert.deepEqual(detail.timeline.map(({revision,status,actor}) => [revision,status,actor]),
      [[3,'resolved','night-shift'],[2,'acknowledged',null],[1,'open',null]]);
    assert.ok(detail.timeline.every(e => /^\d{4}-\d\d-\d\d/.test(e.recorded)));
    const queue = await json(await app.request(api + '?status=resolved'));
    assert.deepEqual(queue.incidents, [detail.incident]);
    assert.deepEqual(queue.summary, {open:1, acknowledged:0, resolved:1});
    assert.equal((await app.request(api + '/42')).status, 404);
    const missing = await app.request('/incidents/42');
    assert.equal(missing.status, 404);
    assert.doesNotMatch(await missing.text(), /Review latest incident/);
    assert.equal((await app.json('POST', api + '/42/transition',{action:'resolve',revision:2})).status,404);
  });
});

test('a failed audit insert rolls back the incident and its number', async t => {
  const database = join(directory(t), 'atomic.sqlite');
  await t.test('initialize schema', async t => { await testClient(t, {pkg, database}); });
  const disk = new DatabaseSync(database);
  try { disk.exec("CREATE TRIGGER stop_event BEFORE INSERT ON oncall_events BEGIN SELECT RAISE(ABORT,'no audit'); END"); }
  finally { disk.close(); }
  await t.test('no partial change is exposed', async t => {
    const app = await testClient(t, {pkg, database});
    assert.equal((await app.json('POST', api, draft)).status, 500);
    assert.deepEqual((await json(await app.request(api))).incidents, []);
  });
  const recovered = new DatabaseSync(database);
  try { recovered.exec('DROP TRIGGER stop_event'); } finally { recovered.close(); }
  const app = await testClient(t, {pkg, database});
  assert.equal((await json(await app.json('POST', api, draft), 201)).id, 1);
});

test('a filtered page cursor does not repeat rows or skip older incidents', async t => {
  const app = await testClient(t, {pkg});
  for (let n=1; n<=14; n++) await json(await app.json('POST',api,{...draft,title:`Report ${n}`}),201);
  await json(await app.json('POST', api + '/4/transition', {action:'acknowledge',revision:1}));
  const first = await json(await app.request(api + '?status=open'));
  assert.deepEqual(first.incidents.map(r => r.id), [14,13,12,11,10,9,8,7,6,5,3,2]);
  const older = await json(await app.request(`${api}?status=open&before=${first.next_before}`));
  assert.deepEqual(older.incidents.map(r => r.id), [1]);
  assert.equal(older.next_before, null);
});

test('PostgreSQL writers never reuse a number or append two events for one revision', {
  skip: !process.env.HUM_TEST_ONCALL,
}, async t => {
  const database = process.env.HUM_TEST_ONCALL;
  const {Client} = createRequire(new URL('../host/postgres.mjs', import.meta.url))('pg');
  const admin = new Client({connectionString:database});
  await admin.connect();
  t.after(() => admin.end());
  assert.equal((await admin.query("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace LIMIT 1")).rowCount, 0,
    'HUM_TEST_ONCALL must name an empty disposable database');
  try {
    await t.test('concurrent requests', async t => {
      const app = await testClient(t, {pkg, database, writers:2});
      // Hold the table until both writers are waiting to mutate it, instead of
      // depending on scheduling two fetches close enough together to overlap.
      async function together(table, submit) {
        await admin.query('BEGIN');
        let replies;
        try {
          await admin.query(`LOCK TABLE public.${table} IN SHARE MODE`);
          replies = Promise.all(submit());
          const deadline = Date.now() + 3500;
          for (;;) {
            const {rows:[{waiting}]} = await admin.query("SELECT count(*)::int AS waiting FROM pg_locks WHERE relation=$1::regclass AND NOT granted AND mode='RowExclusiveLock'", ['public.' + table]);
            if (waiting >= 2) break;
            assert.ok(Date.now() < deadline, `Expected two concurrent writers on ${table}`);
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        } finally { await admin.query('ROLLBACK'); }
        return replies;
      }
      const open = title => app.json('POST', api, {...draft, title});
      const titles = ['Checkout delayed','Requests timing out'];
      const creates = await together('oncall_sequence', () => titles.map(open));
      const ids = [];
      for (const [i,res] of creates.entries()) {
        // Serializable writers may lose to a concurrent commit; retry the rejected creation only.
        const row = await json(res.status === 409 ? await open(titles[i]) : res, 201);
        assert.equal(row.title, titles[i]); ids.push(row.id);
      }
      assert.deepEqual(ids.sort(), [1,2]);
      const move = () => app.json('POST', api + '/1/transition', {action:'acknowledge', revision:1});
      const results = await together('oncall_incidents', () => [move(), move()]);
      assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
      const detail = await json(await app.request(api + '/1'));
      assert.deepEqual(detail.timeline.map(e => [e.status,e.revision]), [['acknowledged',2],['open',1]]);
      const queue = await json(await app.request(api + '?status=acknowledged'));
      assert.deepEqual(queue.incidents,[detail.incident]);
      assert.deepEqual(queue.summary,{open:1,acknowledged:1,resolved:0});
    });
  } finally { await admin.query('DROP TABLE IF EXISTS public.oncall_events, public.oncall_incidents, public.oncall_sequence, public.hum_migrations'); }
});
