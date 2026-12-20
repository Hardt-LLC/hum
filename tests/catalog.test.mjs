import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from './serve.mjs';

for (const driver of ['SQLite', 'PostgreSQL']) {
  test(`catalog batches and pages joined rows on ${driver}`, {
    skip: driver === 'PostgreSQL' && !process.env.HUM_TEST_CATALOG,
  }, async t => {
    const database = driver === 'SQLite' ? ':memory:' : process.env.HUM_TEST_CATALOG;
    if (driver === 'PostgreSQL') {
      const { Client } = await import('pg');
      const admin = new Client({ connectionString: database });
      await admin.connect();
      let ours = false;
      t.after(async () => {
        try {
          if (ours) await admin.query('DROP TABLE IF EXISTS public.catalog_items, public.catalog_brands, public.hum_migrations');
        } finally { await admin.end(); }
      });
      const existing = await admin.query("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
      assert.equal(existing.rowCount, 0, 'HUM_TEST_CATALOG requires a dedicated disposable database with an empty public schema');
      ours = true;
    }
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
      const inserted = await post([c, b, a]);
      assert.equal(inserted.status, 201);
      assert.deepEqual(await inserted.json(), { inserted: 3 });
      assert.deepEqual(await list('/items'), [A, B, C]);
      assert.deepEqual(await list('/items/branded'), [B, C]);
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
    });
  });
}
