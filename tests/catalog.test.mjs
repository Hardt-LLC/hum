import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from './serve.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../host/database.mjs';

// The shipped four-step ledger is an upgrade fixture, not today's schema.
const original = [
  ['brands', 'CREATE TABLE catalog_brands(id BIGINT PRIMARY KEY NOT NULL,name TEXT NOT NULL)'],
  ['items', 'CREATE TABLE catalog_items(id BIGINT PRIMARY KEY NOT NULL, name TEXT NOT NULL, display_rank BIGINT NOT NULL, brand_id BIGINT REFERENCES catalog_brands(id))'],
  ['browse-index', 'CREATE INDEX catalog_display ON catalog_items(display_rank,id)'],
  ['first-brand', "INSERT INTO catalog_brands(id,name) VALUES (1,'Field Press')"],
].map(([id, sql]) => ({id, sql}));

test('publisher inventory resumes after a deleted item and scopes both the page and its lookahead', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hum-inventory-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const keys = join(dir, 'keys'), database = join(dir, 'catalog.db');
  const issue = brand => ({Authorization: 'Bearer ' + execFileSync('./hum',
    ['key', `publisher-${brand}`, keys, '--roles', `brand-${brand}`], {encoding:'utf8'}).trim()});
  const first = issue(1), second = issue(2);
  const inventory = async t => {
    const events = [];
    const base = await serve(t, 'catalog', event => events.push(event), {database, keys});
    const select = (query, headers = first) => fetch(`${base}/brands/selection?${query}`, {headers});
    const post = (path, body) => fetch(base + path, {method:'POST', headers:{...first, 'Content-Type':'application/json'}, body:JSON.stringify(body)});
    const get = (brand, args = '', headers = first) => fetch(`${base}/brands/inventory?brand_id=${brand}${args}`, {headers});
    const page = async (...args) => { const res = await get(...args); assert.equal(res.status, 200); return res.json(); };
    return {post, get, page, select, events};
  };
  const item = (id, brand_id) => ({id, brand_id, name:`Book ${id}`, rank:100-id});
  let resume;
  await t.test('issue a cursor and authorize each page independently', async t => {
    const {post, get, page} = await inventory(t);
    assert.equal((await post('/brands', {id:2, name:'Archive', imprint:'Press'})).status, 201);
    assert.equal((await post('/items', [item(50,1), item(20,2), item(10,1), item(70,2), item(30,1), item(40,null)])).status, 201);
    const start = await page(1, '&size=2');
    assert.deepEqual(start.items, [item(10,1), item(30,1)]);
    assert.equal(typeof start.next, 'string');
    resume = '&size=2&cursor=' + encodeURIComponent(start.next);
    assert.equal((await get(2, resume, {...first, 'X-Hum-Roles':'brand-2'})).status, 403);
    assert.equal((await get(1, resume, {})).status, 401);
    assert.deepEqual(await page(2, resume, second), {items:[item(70,2)], next:null});
    for (const suffix of ['&cursor=', '&cursor=id1.0', '&cursor=id1.030', '&cursor=id1.9007199254740992',
      '&cursor=%20id1.30', '&cursor=id1.10&cursor=id1.30', '&size=2&size=1', '&size=0', '&size=65', '&brand_id=2']) {
      assert.equal((await get(1, suffix)).status, 400, suffix);
    }
  });
  await t.test('return a complete ordered selection or disclose no rows', async t => {
    const {select, events} = await inventory(t);
    const query = 'brand_id=1&id=50&id=10&%69d=30';
    const found = await select(query);
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), [item(50,1), item(10,1), item(30,1)]);
    const statements = res => events.find(e => e.event === 'request' && e.requestId === res.headers.get('x-request-id'))?.statements;
    assert.equal(statements(found), 1);
    assert.equal((await select(query, {})).status, 401);
    const denied = await select(query, second);
    assert.equal(denied.status, 403);
    assert.equal(statements(denied) ?? 0, 0);
    for (const id of [20, 40, 999]) {
      const missing = await select(`brand_id=1&id=10&id=${id}`);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), {error:'Selection not found'});
    }
    for (const tail of ['', '&id=01', '&id=10&id=10', '&id=1&brand_id=2', '&id=30&other=1',
      Array.from({length:17}, (_, i) => `&id=${i+1}`).join('')]) {
      assert.equal((await select('brand_id=1' + tail)).status, 400, tail);
    }
  });
  // The host owns SQLite exclusively. Delete the cursor row between two real runs.
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(database);
  try { assert.equal(db.prepare('DELETE FROM catalog_items WHERE brand_id=1 AND id IN (10,30)').run().changes, 2); } finally { db.close(); }
  const {post, page} = await inventory(t);
  assert.equal((await post('/items', [item(5,1), item(60,1)])).status, 201);
  assert.deepEqual(await page(1, resume), {items:[item(50,1), item(60,1)], next:null});
  assert.deepEqual(await page(1, '&cursor=id1.9007199254740991'), {items:[], next:null});
});

for (const driver of ['SQLite', 'PostgreSQL']) {
  test(`catalog batches and pages joined rows on ${driver}`, {
    skip: driver === 'PostgreSQL' && !process.env.HUM_TEST_CATALOG,
  }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'hum-catalog-'));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const database = driver === 'SQLite' ? join(dir, 'catalog.db') : process.env.HUM_TEST_CATALOG;
    let admin;
    if (driver === 'PostgreSQL') {
      const { Client } = await import('pg');
      admin = new Client({ connectionString: database });
      await admin.connect();
      let ours = false;
      t.after(async () => {
        try {
          if (ours) await admin.query('DROP TABLE IF EXISTS public.catalog_bookmarks, public.catalog_feature_notes, public.catalog_features, public.catalog_items, public.catalog_brands, public.hum_migrations');
        } finally { await admin.end(); }
      });
      const existing = await admin.query("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
      assert.equal(existing.rowCount, 0, 'HUM_TEST_CATALOG requires a dedicated disposable database with an empty public schema');
      ours = true;
    }
    const previous = await openDatabase(database, original);
    try {
      await previous.begin(false);
      assert.equal(await previous.request(JSON.stringify(['execute', 'INSERT INTO catalog_brands(id,name) VALUES (?,?)', [7, 'Archive']])), '1');
      assert.equal(await previous.finish(true), true);
    } finally { await previous.close(); }
    // Upgrade the last published catalog unchanged, including the original seed and indexes.
    const prior = await openDatabase(database, [...original, ...[
      ['brand-imprint', "ALTER TABLE catalog_brands ADD COLUMN imprint TEXT NOT NULL DEFAULT 'Independent'"],
      ['brand-rank-index', 'CREATE INDEX catalog_brand_rank ON catalog_items(brand_id,display_rank)'],
      ['brand-item-index', 'CREATE INDEX catalog_brand_item ON catalog_items(brand_id,id)'],
      ['featured-items', 'CREATE TABLE catalog_features(brand_id BIGINT NOT NULL REFERENCES catalog_brands(id),item_id BIGINT NOT NULL REFERENCES catalog_items(id),PRIMARY KEY (brand_id,item_id))'],
      ['published-name-index', 'CREATE INDEX catalog_published_name ON catalog_items(brand_id,name) WHERE brand_id IS NOT NULL'],
      ['feature-notes', 'CREATE TABLE catalog_feature_notes(brand_id BIGINT NOT NULL,item_id BIGINT NOT NULL,note TEXT NOT NULL,FOREIGN KEY (brand_id,item_id) REFERENCES catalog_features(brand_id,item_id) ON DELETE CASCADE)'],
      ['feature-note-key', 'CREATE UNIQUE INDEX catalog_feature_note_key ON catalog_feature_notes(brand_id,item_id)'],
    ].map(([id, sql]) => ({id, sql}))]);
    await prior.close();
    await t.test('import, join, and seek', async t => {
      const events = [];
      const base = await serve(t, 'catalog', event => events.push(event), { database });
      const post = items => fetch(base + '/items', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(items) });
      const list = async path => {
        const response = await fetch(base + path);
        assert.equal(response.status, 200);
        return response.json();
      };
      const item = (id, name, rank, brand_id) => ({ id, name, rank, brand_id });
      const a = item(4, 'Loose leaf', 1, null), b = item(17, "Mica's ?; 雪", 1, 1), c = item(2, 'Almanac', 2, 1);
      const A = { ...a, brand_name: null }, B = { ...b, brand_name: 'Field Press' }, C = { ...c, brand_name: 'Field Press' };
      assert.deepEqual(await list('/brands'), [
        {id:1, name:'Field Press', imprint:'Independent'}, {id:7, name:'Archive', imprint:'Independent'},
      ]);
      const addBrand = data => fetch(base + '/brands', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)});
      const brand = {id:8, name:"Ink's ?; 雪", imprint:'Small press'};
      const added = await addBrand(brand);
      assert.equal(added.status, 201);
      assert.deepEqual(await added.json(), brand);
      assert.equal((await addBrand(brand)).status, 500);
      for (const patch of [{id:0}, {id:9007199254740992}, {imprint:null}, {name:'A\0B'}, {extra:'no'}]) {
        assert.equal((await addBrand({...brand, ...patch})).status, 422);
      }
      assert.deepEqual(await list('/brands?after_id=7&size=1'), [brand]);
      assert.deepEqual(await list('/items/stats'), []);
      const inserted = await post([c, b, a]);
      assert.equal(inserted.status, 201);
      assert.deepEqual(await inserted.json(), { inserted: 3 });
      assert.deepEqual(await list('/items'), [A, B, C]);
      assert.deepEqual(await list('/items/branded'), [B, C]);
      const first = {id:1, name:'Field Press', imprint:'Independent'};
      const archive = {id:7, name:'Archive', imprint:'Independent'};
      const matching = '/brands/matching-items';
      const matched = await fetch(base + matching);
      assert.equal(matched.status, 200);
      assert.deepEqual(await matched.json(), [first], 'two matching items still return one brand');
      assert.equal(events.find(e => e.event === 'request' && e.requestId === matched.headers.get('x-request-id'))?.statements, 1);
      assert.deepEqual(await list(matching + '?mode=without'), [archive, brand]);
      assert.deepEqual(await list(matching + '?mode=without&after_id=7&size=1'), [brand]);
      assert.deepEqual(await list(matching + '?name=Loose%20leaf'), [], 'a NULL foreign key cannot match a parent');
      assert.deepEqual(await list(matching + '?mode=without&min_rank=3'), [first, archive, brand]);
      assert.deepEqual(await list(matching + '?name=' + encodeURIComponent(b.name)), [first]);
      assert.deepEqual(await list(matching + '?name=' + encodeURIComponent(b.name) + '&min_rank=2'), [],
        'the same child must satisfy both conditions');
      const threshold = await fetch(base + matching + '?count=2&min_rank=1');
      assert.equal(threshold.status, 200);
      assert.deepEqual(await threshold.json(), [first]);
      assert.equal(events.find(e => e.event === 'request' && e.requestId === threshold.headers.get('x-request-id'))?.statements, 1);
      assert.deepEqual(await list(matching + '?count=3'), [], 'unbranded inventory does not count towards any publisher');
      assert.deepEqual(await list(matching + '?count=2&name=' + encodeURIComponent(b.name)), [], 'filter before testing cardinality');
      assert.deepEqual(await list(matching + '?count=2&mode=without&size=1'), [archive], 'filter before paging parents');
      assert.deepEqual(await list(matching + '?count=3&mode=without'), [first, archive, brand], 'include parents with no items');
      for (const args of ['mode=unknown', 'min_rank=1.5', 'size=0', 'after_id=1&after_id=2', 'name=', 'table=items',
        'count=0', 'count=1.5', 'count=4294967296', 'count=2&count=1', 'feature_note=']) {
        assert.equal((await fetch(`${base}${matching}?${args}`)).status, 400, args);
      }
      assert.deepEqual(await list('/brands/items?size=1'), [{brand:first, items:[c, b]}]);
      const collections = await fetch(base + '/brands/items?size=3');
      assert.equal(collections.status, 200);
      assert.deepEqual(await collections.json(), [{brand:first, items:[c, b]}, {brand:archive, items:[]}, {brand, items:[]}]);
      const collectionCall = events.find(e => e.event === 'request' && e.requestId === collections.headers.get('x-request-id'));
      assert.equal(collectionCall?.statements, 1, 'loading three parent collections does not query each brand');
      assert.deepEqual(await list('/brands/items?size=1&after_id=1'), [{brand:archive, items:[]}]);
      assert.deepEqual(await list('/brands/items?after_id=8'), []);
      const filtered = await fetch(base + '/brands/items?name=' + encodeURIComponent(b.name) + '&min_rank=1&size=2');
      assert.equal(filtered.status, 200);
      assert.deepEqual(await filtered.json(), [{brand:first, items:[b]}, {brand:archive, items:[]}]);
      assert.equal(events.find(e => e.event === 'request' && e.requestId === filtered.headers.get('x-request-id'))?.statements, 1);
      assert.deepEqual(await list('/brands/items?min_rank=1&size=1'), [{brand:first, items:[c, b]}]);
      assert.deepEqual(await list('/brands/items?name=' + encodeURIComponent(b.name) + '&min_rank=2&size=1'), [{brand:first, items:[]}]);
      assert.deepEqual(await list('/brands/items?min_rank=2&after_id=1&size=2'), [{brand:archive, items:[]}, {brand, items:[]}]);
      assert.deepEqual(await list('/brands/items?min_rank=2&after_id=8'), []);
      for (const args of ['mode=with', 'name=', 'min_rank=1.1', 'min_rank=9007199254740992', 'name=a&name=b']) {
        assert.equal((await fetch(`${base}/brands/items?${args}`)).status, 400, args);
      }

      const feature = (brand_id, item_id, replaces) => fetch(base + '/brands/featured', {method:'POST',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({brand_id, item_id, replaces})});
      assert.equal((await feature(1, 2)).status, 201);
      assert.equal((await feature(1, 4)).status, 201);
      assert.equal((await feature(7, 2)).status, 201); // An item can appear under multiple brands.
      const annotate = (brand_id, item_id, note) => fetch(base + '/brands/feature-notes', {method:'POST',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({brand_id, item_id, note})});
      const notes = '/brands/feature-notes?brand_id=';
      const featureNote = (brand_id, item_id, note) => ({brand_id, item_id, note});
      assert.equal((await annotate(7, 2, 'Archive only')).status, 201);
      const bookmark = (reader_id, brand_id, item_id) => fetch(base + '/brands/bookmarks', {method:'POST',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({reader_id, brand_id, item_id})});
      assert.equal((await bookmark(8, 1, 2)).status, 500, 'a note in another brand does not satisfy the composite reference');
      assert.equal((await bookmark(99, 7, 2)).status, 500, 'the reader must also be an existing brand');
      assert.equal((await bookmark(8, 7, 2)).status, 201);
      assert.deepEqual(await list(notes + '1'), [featureNote(1, 2, null), featureNote(1, 4, null)],
        'an item annotated by another brand is still an unmatched left join');
      const text = "Field's ?; 雪";
      assert.equal((await annotate(1, 2, text)).status, 201);
      assert.equal((await bookmark(1, 1, 2)).status, 201);
      assert.equal((await bookmark(8, 1, 2)).status, 500, 'one bookmark per reader; never silently replace the original');
      const saved = {reader_id:1, brand_id:1, item_id:2, note:text};
      assert.deepEqual(await list('/brands/bookmarks'), [saved, {reader_id:8, brand_id:7, item_id:2, note:'Archive only'}]);
      assert.deepEqual(await list('/brands/bookmarks?after_id=1&size=1'), [{reader_id:8, brand_id:7, item_id:2, note:'Archive only'}]);
      assert.deepEqual(await list(matching + '?feature_note=Archive%20only'), [],
        'a feature note from another brand on the very same item must not qualify its publisher');
      const annotated = matching + '?feature_note=' + encodeURIComponent(text);
      assert.deepEqual(await list(annotated), [first]);
      assert.deepEqual(await list(annotated + '&count=2'), [], 'one matching item cannot qualify another item by the same publisher');
      assert.deepEqual(await list(annotated + '&name=' + encodeURIComponent(b.name)), [], 'the note and item filters must match the same item');
      assert.equal((await annotate(1, 2, 'overwrite')).status, 409, 'each brand can annotate its feature only once');
      assert.equal((await annotate(7, 4, 'not featured here')).status, 409);
      assert.deepEqual(await list(notes + '1&size=1'), [featureNote(1, 2, text)]);
      assert.deepEqual(await list(notes + '1&after_id=2'), [featureNote(1, 4, null)]);
      assert.deepEqual(await list(notes + '7'), [featureNote(7, 2, 'Archive only')]);
      assert.deepEqual(await list(notes + '8'), []);
      for (const args of ['', '?brand_id=0', '?brand_id=1&brand_id=7', '?brand_id=1&scope=all']) {
        assert.equal((await fetch(base + '/brands/feature-notes' + args)).status, 400);
      }
      const board = (brand_id, brand, item_id, name, rank) => ({brand_id, brand, item_id, name, rank});
      const one = board(1, 'Field Press', 2, 'Almanac', 2);
      const two = board(7, 'Archive', 2, 'Almanac', 2);
      const three = board(1, 'Field Press', 4, 'Loose leaf', 1);
      assert.deepEqual(await list('/brands/feature-board'), [one, two, three]);
      assert.deepEqual(await list('/brands/feature-board?match=Almanac&size=1'), [one]);
      assert.deepEqual(await list('/brands/feature-board?match=Field%20Press&min_rank=2'), [one]);
      assert.deepEqual(await list('/brands/feature-board?match=Absent'), []);
      assert.deepEqual(await list('/brands/feature-stats'), [
        {brand_id:1, featured:2, min:1, max:2, total:3},
        {brand_id:7, featured:1, min:2, max:2, total:2},
        {brand_id:8, featured:0, min:null, max:null, total:null},
      ]);
      assert.deepEqual(await list('/brands/feature-stats?min_items=2&size=1'), [
        {brand_id:1, featured:2, min:1, max:2, total:3},
      ]);
      assert.deepEqual(await list('/brands/feature-stats?min_rank=2&min_items=2'), []);
      for (const [metric, value] of [['count', 2], ['min', 1], ['max', 2], ['sum', 3]]) {
        assert.deepEqual(await list(`/brands/feature-stats?metric=${metric}&min_items=2`), [{brand_id:1, value}]);
        assert.deepEqual((await list(`/brands/feature-stats?metric=${metric}`))[2], {brand_id:8, value:metric === 'count' ? 0 : null});
      }
      assert.equal((await fetch(base + '/brands/feature-stats?metric=raw')).status, 400);
      assert.equal((await fetch(base + '/brands/feature-board?order=item_id')).status, 400);
      assert.equal((await fetch(base + '/brands/feature-stats?min_items=-1')).status, 400);
      assert.deepEqual(await list('/brands/featured?size=1'), [{brand:first, items:[a, c]}]);
      const featured = await fetch(base + '/brands/featured?size=3');
      assert.equal(featured.status, 200);
      assert.deepEqual(await featured.json(), [{brand:first, items:[a, c]}, {brand:archive, items:[c]}, {brand, items:[]}]);
      assert.equal(events.find(e => e.event === 'request' && e.requestId === featured.headers.get('x-request-id'))?.statements, 1);
      assert.deepEqual(await list('/brands/featured?after_id=1&size=1'), [{brand:archive, items:[c]}]);
      assert.deepEqual(await list('/brands/featured?after_id=8'), []);
      assert.equal((await feature(1, 4, 2)).status, 409, 'an already featured replacement must not remove the old item');
      assert.deepEqual(await list('/brands/featured?size=1'), [{brand:first, items:[a, c]}]);
      assert.equal((await feature(7, 17, 4)).status, 409); // New link was inserted before checking the old one.
      assert.deepEqual(await list('/brands/featured?after_id=1&size=1'), [{brand:archive, items:[c]}]);
      assert.equal((await feature(7, 17, 2)).status, 201);
      assert.equal((await feature(7, 2, 17)).status, 201);
      assert.deepEqual(await list('/brands/bookmarks'), [saved], 'cascade removes only bookmarks on the replaced feature’s note');
      assert.deepEqual(await list(notes + '7'), [featureNote(7, 2, null)], 're-featuring an item does not revive its old note');
      assert.deepEqual(await list(notes + '1&size=1'), [featureNote(1, 2, text)], 'removing a feature did not delete another brand’s note');
      assert.equal((await feature(7, 17, 2)).status, 201);
      assert.deepEqual(await list('/brands/feature-board?match=' + encodeURIComponent(b.name)),
        [board(7, 'Archive', b.id, b.name, b.rank)]);
      assert.deepEqual(await list('/brands/featured?after_id=1&size=1'), [{brand:archive, items:[b]}]);
      assert.deepEqual(await list('/brands/featured?size=1'), [{brand:first, items:[a, c]}]);
      const byFeature = '/brands/featured?min_item_id=4&min_rank=1&order=asc';
      const selected = await fetch(base + byFeature + '&size=3');
      assert.equal(selected.status, 200);
      assert.deepEqual(await selected.json(), [{brand:first, items:[a]}, {brand:archive, items:[b]}, {brand, items:[]}]);
      assert.equal(events.find(e => e.event === 'request' && e.requestId === selected.headers.get('x-request-id'))?.statements, 1);
      assert.deepEqual(await list('/brands/featured?size=1&order=asc'), [{brand:first, items:[c, a]}]);
      assert.deepEqual(await list('/brands/featured?min_item_id=2&publisher_id=1'),
        [{brand:first, items:[c]}, {brand:archive, items:[b]}, {brand, items:[]}], 'an item with a NULL publisher does not satisfy equality');
      const named = byFeature + '&name=' + encodeURIComponent(b.name);
      assert.deepEqual(await list(named + '&size=1'), [{brand:first, items:[]}]);
      assert.deepEqual(await list(named + '&size=1&after_id=1'), [{brand:archive, items:[b]}]);
      assert.deepEqual(await list(named + '&after_id=8'), []);
      assert.deepEqual(await list('/brands/featured?min_item_id=4&min_rank=2'),
        [{brand:first, items:[]}, {brand:archive, items:[]}, {brand, items:[]}], 'the link and child tests must match the same feature');
      for (const args of ['min_item_id=1.5', 'min_item_id=9007199254740992', 'order=rank', 'name=', 'min_rank=1&min_rank=2', 'size=65']) {
        const invalid = await fetch(`${base}/brands/featured?${args}`);
        assert.equal(invalid.status, 400, args);
        await invalid.arrayBuffer();
        const event = events.find(e => e.event === 'request' && e.requestId === invalid.headers.get('x-request-id'));
        assert.ok(event, args);
        assert.equal(event.statements ?? 0, 0, args);
      }
      assert.equal((await feature(7, 17)).status, 409);
      assert.equal((await feature(7, 99)).status, 409);
      assert.equal((await feature(7, 17, 17)).status, 422);
      assert.equal((await feature(1, 17)).status, 201);
      assert.deepEqual((await list('/brands/feature-board')).map(row => [row.brand_id, row.item_id]),
        [[1, 2], [1, 4], [1, 17], [7, 17]]);
      assert.deepEqual(await list('/items/related?size=2'), [
        {id:4, name:'Loose leaf', rank:1, brand:null},
        {id:17, name:"Mica's ?; 雪", rank:1, brand:{id:1, name:'Field Press', imprint:'Independent'}},
      ]);
      assert.deepEqual(await list('/items/stats'), [
        {brand_id:null, items:1, ranked:1, min:1, max:1, total:1},
        {brand_id:1, items:2, ranked:2, min:1, max:2, total:3},
      ]);
      assert.deepEqual(await list('/items/stats?min_rank=2&size=1'), [
        {brand_id:1, items:1, ranked:1, min:2, max:2, total:2},
      ]);
      for (const args of ['size=0', 'size=257', 'min_rank=-1', 'size=2&size=3', 'group=brand_id']) {
        assert.equal((await fetch(`${base}/items/stats?${args}`)).status, 400, args);
      }
      assert.deepEqual(await list('/items?size=1'), [A]);
      assert.deepEqual(await list('/items?size=2&after_rank=1&after_id=4'), [B, C]);
      assert.deepEqual(await list('/items?after_rank=2&after_id=2'), []);
      assert.deepEqual(await list('/items?size=2&order=desc'), [C, B]);
      assert.deepEqual(await list('/items?order=desc&after_rank=1&after_id=17'), [A]);
      for (const args of ['size=0', 'size=257', 'after_id=4', 'after_rank=1', 'order=sideways', 'size=1&size=2']) {
        assert.equal((await fetch(`${base}/items?${args}`)).status, 400, args);
      }
      // A new row sorting before the cursor does not move the next page.
      assert.equal((await post([item(3, 'Inserted later', 0, 1)])).status, 201);
      assert.deepEqual(await list('/items?after_rank=1&after_id=4'), [B, C]);

      const fresh = item(25, 'Must not leak', 3, null);
      assert.equal((await post([fresh, c])).status, 500); // duplicate primary key in the second row
      assert.equal((await post([fresh, item(26, 'Unknown brand', 3, 99)])).status, 500);
      assert.equal((await post([fresh, { id: 26, rank: 3, name: 'Missing brand field' }])).status, 422);
      const batch = Array.from({ length: 17 }, (_, i) => item(50 + i, `Item ${i}`, 4, null));
      assert.equal((await post(batch)).status, 422);
      assert.deepEqual(await list('/items?after_rank=2&after_id=2'), []);
      const full = await post(batch.slice(0, 16)); // exactly 64 bindings
      assert.equal(full.status, 201);
      assert.deepEqual(await full.json(), { inserted: 16 });
      const call = events.find(event => event.event === 'request' && event.requestId === full.headers.get('x-request-id'));
      assert.equal(call?.statements, 1, 'a 64-binding shipment must not become 16 separate SQL calls');
      assert.deepEqual((await list('/items?after_rank=2&after_id=2')).map(row => row.id), batch.slice(0, 16).map(row => row.id));

      // Ninety-six names alone exceed the reply budget of one SQL call.
      const wide = Array.from({length: 96}, (_, i) => item(100 + i, '\x01'.repeat(120), 5, 1));
      for (let i = 0; i < wide.length; i += 16) assert.equal((await post(wide.slice(i, i + 16))).status, 201);
      const expected = wide.map(row => ({...row, brand_name: 'Field Press'}));
      assert.deepEqual(await list('/items?size=256&after_rank=4&after_id=65'), expected);
      assert.deepEqual(await list('/items/branded?size=96&order=desc'), expected.reverse());
      assert.equal((await fetch(base + '/brands/items?size=1')).status, 500, 'oversized collections are not partial successes');
      assert.equal((await fetch(base + '/brands/items?min_rank=5&size=1')).status, 500);
      assert.deepEqual(await list('/brands/items?name=Almanac&size=1'), [{brand:first, items:[c]}],
        'unmatched rows must not consume the SQL reply budget');
      assert.deepEqual(await list('/brands/items?after_id=7'), [{brand, items:[]}]);
    });
    await t.test('the upgrade indexes named items with a publisher, not unbranded inventory', async () => {
      if (admin) {
        const {rows} = await admin.query(`SELECT pg_get_indexdef(indexrelid,1,true) AS publisher,
          pg_get_indexdef(indexrelid,2,true) AS item, pg_get_expr(indpred,indrelid) AS predicate FROM pg_index
          WHERE indexrelid='public.catalog_published_name'::regclass AND indrelid='public.catalog_items'::regclass`);
        assert.equal(rows[0].publisher, 'brand_id');
        assert.equal(rows[0].item, 'name');
        assert.match(rows[0].predicate, /^\(?brand_id IS NOT NULL\)?$/i);
      } else {
        const {DatabaseSync} = await import('node:sqlite');
        const db = new DatabaseSync(database, {readOnly:true});
        try {
          assert.deepEqual(db.prepare('PRAGMA index_info(catalog_published_name)').all().map(c => c.name), ['brand_id', 'name']);
          const indexed = 'SELECT id FROM catalog_items INDEXED BY catalog_published_name';
          assert.deepEqual(db.prepare(`${indexed} WHERE brand_id IS NOT NULL AND name = ?`).all('Almanac').map(r => r.id), [2]);
          assert.throws(() => db.prepare(indexed).all(), /no query solution/i);
        } finally { db.close(); }
      }
    });
    await t.test('safe stored integers stay exact; an unsafe sum fails only this request', async t => {
      // Model a preexisting DB with legal BIGINTs outside the shipment API's u32 range.
      const seed = `INSERT INTO catalog_brands(id,name) VALUES (-9007199254740991,'South'),(9007199254740991,'North');
        INSERT INTO catalog_items(id,name,display_rank,brand_id) VALUES (300,'Exact',9007199254740991,7),(301,'Together',6,7),(-9007199254740991,'First',-9007199254740991,8)`;
      if (admin) await admin.query(seed);
      else {
        const {DatabaseSync} = await import('node:sqlite');
        const db = new DatabaseSync(database);
        try { db.exec(seed); } finally { db.close(); }
      }
      const base = await serve(t, 'catalog', undefined, {database});
      assert.equal((await fetch(base + '/items/stats?min_rank=6')).status, 500);
      assert.equal((await fetch(base + '/items/stats?metric=sum&min_rank=6')).status, 500);
      for (const [metric, value] of [['count', 2], ['min', 6], ['max', 9007199254740991]]) {
        const res = await fetch(`${base}/items/stats?metric=${metric}&min_rank=6`);
        assert.equal(res.status, 200, `${metric} must not compute an unrelated unsafe sum`);
        assert.deepEqual(await res.json(), [{brand_id:7, value}]);
      }
      const next = await fetch(base + '/items/related?size=1&order=desc');
      assert.equal(next.status, 200);
      assert.deepEqual(await next.json(), [{id:300, name:'Exact', rank:9007199254740991,
        brand:{id:7, name:'Archive', imprint:'Independent'}}]);
      const page = await fetch(base + '/items/related?after_rank=9007199254740991&after_id=300&size=1&order=desc');
      assert.equal((await page.json())[0].id, 301);
      assert.equal((await (await fetch(base + '/items?size=1&after_rank=-9007199254740991&after_id=-9007199254740991')).json())[0].id, 3);
      assert.deepEqual(await (await fetch(base + '/brands?after_id=9007199254740991')).json(), []);
      // A later matching parent must not displace an earlier parent with no match on the current page.
      const empty = await fetch(base + '/brands/items?after_id=-9007199254740991&size=1&min_rank=9007199254740991');
      assert.deepEqual(await empty.json(), [{brand:{id:1, name:'Field Press', imprint:'Independent'}, items:[]}]);
      const continuation = await fetch(base + '/brands/items?after_id=1&size=1&min_rank=9007199254740991');
      assert.deepEqual(await continuation.json(), [{brand:{id:7, name:'Archive', imprint:'Independent'},
        items:[{id:300, name:'Exact', rank:9007199254740991, brand_id:7}]}]);
      assert.equal((await (await fetch(base + '/brands?after_id=-9007199254740991&size=1')).json())[0].id, 1);
      for (const key of ['9007199254740992', '-9007199254740992', '01', '-0', '%2B1', '1.0', '1e2', '1&after_id=2']) {
        assert.equal((await fetch(`${base}/brands?after_id=${key}`)).status, 400, key);
      }
    });
    await t.test('an exact grouped total can cancel after intermediate signed 64-bit overflow', async t => {
      const values = Array.from({length:2050}, (_, i) => `(${i + 500},'Page',${i < 1025 ? '-' : ''}9007199254740991,1)`);
      const seed = `DELETE FROM catalog_features; DELETE FROM catalog_items;
        INSERT INTO catalog_items(id,name,display_rank,brand_id) VALUES ${values.join(',')};
        INSERT INTO catalog_features(brand_id,item_id) SELECT 1,id FROM catalog_items WHERE id < 757`;
      if (admin) await admin.query(seed);
      else {
        const {DatabaseSync} = await import('node:sqlite');
        const db = new DatabaseSync(database);
        try { db.exec(seed); } finally { db.close(); }
      }
      const base = await serve(t, 'catalog', undefined, {database});
      assert.equal((await fetch(base + '/brands/items?after_id=0&size=1')).status, 500, 'more than 256 joined rows cannot be truncated');
      assert.equal((await fetch(base + '/brands/featured?after_id=0&size=1')).status, 500, 'a through page never splits a parent with 257 links');
      assert.deepEqual((await (await fetch(base + '/brands/featured?after_id=1&size=1')).json())[0].items, []);
      const through = base + '/brands/featured?after_id=0&size=1&order=asc&min_item_id=';
      assert.equal((await fetch(through + '500&name=Page')).status, 500, '257 matching links must still fail');
      const exact = await fetch(through + '501&name=Page');
      assert.equal(exact.status, 200);
      assert.deepEqual((await exact.json())[0].items.map(item => item.id), Array.from({length:256}, (_, i) => 501 + i));
      const emptyFeatures = await fetch(through + '500&name=Absent');
      assert.equal(emptyFeatures.status, 200, '257 nonmatching children consume only one empty parent row');
      assert.deepEqual(await emptyFeatures.json(), [{brand:{id:1,name:'Field Press',imprint:'Independent'},items:[]}]);
      const parents = await fetch(base + '/brands/matching-items?name=Page');
      assert.equal(parents.status, 200);
      assert.deepEqual((await parents.json()).map(brand => brand.id), [1], 'a large child set must not exhaust the parent row budget');
      for (const [count, ids] of [[2050, [1]], [2051, []], [4294967295, []]]) {
        const res = await fetch(`${base}/brands/matching-items?name=Page&count=${count}`);
        assert.equal(res.status, 200);
        assert.deepEqual((await res.json()).map(brand => brand.id), ids, `threshold ${count} on a large related set`);
      }
      const response = await fetch(base + '/items/stats');
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), [{brand_id:1, items:2050, ranked:2050, min:-9007199254740991, max:9007199254740991, total:0}]);
      assert.deepEqual(await (await fetch(base + '/items/stats?metric=sum')).json(), [{brand_id:1, value:0}]);
    });
    if (driver === 'SQLite') await t.test('a selected dangling link is not mistaken for a filtered child', async t => {
      const {DatabaseSync} = await import('node:sqlite');
      const db = new DatabaseSync(database);
      try { db.exec('PRAGMA foreign_keys = OFF; INSERT INTO catalog_features(brand_id,item_id) VALUES (7,2999)'); }
      finally { db.close(); }
      const base = await serve(t, 'catalog', undefined, {database});
      const url = base + '/brands/featured?after_id=1&size=1&name=Absent&min_item_id=';
      assert.equal((await fetch(url + '2999')).status, 500, 'the missing target cannot justify excluding its link');
      assert.deepEqual(await (await fetch(url + '3000')).json(), [{brand:{id:7,name:'Archive',imprint:'Independent'},items:[]}]);
    });
    if (driver === 'SQLite') await t.test('an interior fractional measure is not a valid integer extremum or sum', async t => {
      const {DatabaseSync} = await import('node:sqlite');
      const db = new DatabaseSync(database);
      try { db.exec("INSERT INTO catalog_items(id,name,display_rank,brand_id) VALUES (3100,'Low',0,8),(3101,'Half',1.5,8),(3102,'High',3,8)"); }
      finally { db.close(); }
      const base = await serve(t, 'catalog', undefined, {database});
      for (const metric of ['min', 'max', 'sum']) {
        assert.equal((await fetch(`${base}/items/stats?metric=${metric}`)).status, 500, metric);
      }
      const counts = await fetch(base + '/items/stats?metric=count');
      assert.equal(counts.status, 200);
      assert.deepEqual((await counts.json()).find(group => group.brand_id === 8), {brand_id:8, value:3});
    });
  });
}
