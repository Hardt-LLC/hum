import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from './serve.mjs';

const json = (method, value) => ({method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)});

test('migrate rejects non-SQL apps and rechecks the compiled migration list without reseeding', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-migrate-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const database = join(dir, 'handoff.sqlite');
  const migrate = name => execFileSync('./hum', ['migrate', `examples/${name}`], {
    env: {...process.env, HUM_DATABASE: database}, stdio: 'pipe',
  });
  assert.throws(() => migrate('server'), {status: 1});
  assert.equal(existsSync(database), false);
  migrate('dispatch');
  const db = new DatabaseSync(database);
  try { db.exec("UPDATE notes SET body='edited' WHERE id=1"); } finally { db.close(); }
  migrate('dispatch');
  assert.throws(() => migrate('ledger'), {status: 1});
  const reopened = new DatabaseSync(database, {readOnly: true});
  try { assert.equal(reopened.prepare('SELECT body FROM notes WHERE id=1').get().body, 'edited'); }
  finally { reopened.close(); }
});

for (const driver of ['SQLite', 'PostgreSQL']) {
  test(`Dispatch shares ${driver} state between HTML and JSON across a restart`, {
    skip: driver === 'PostgreSQL' && !process.env.HUM_TEST_DISPATCH,
  }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'hum-dispatch-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const database = driver === 'SQLite' ? join(dir, 'dispatch.sqlite') : process.env.HUM_TEST_DISPATCH;
    if (driver === 'PostgreSQL') {
      const {Client} = await import('pg');
      const admin = new Client({connectionString: database});
      await admin.connect();
      let empty = false;
      t.after(async () => {
        try { if (empty) await admin.query('DROP TABLE IF EXISTS public.notes, public.note_sequence, public.hum_migrations'); }
        finally { await admin.end(); }
      });
      const existing = await admin.query("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
      assert.equal(existing.rowCount, 0, 'HUM_TEST_DISPATCH must point to a separate, empty disposable database');
      empty = true;
      await t.test('a request deadline withdraws readiness and releases its PostgreSQL session without a late commit', async t => {
        const base = await serve(t, 'dispatch', undefined, {database, frameTimeoutMs: 1500});
        await admin.query('BEGIN');
        try {
          await admin.query('SELECT next_id FROM note_sequence FOR UPDATE');
          const response = await fetch(base + '/api/notes', json('POST', {body: 'expired write'}));
          assert.equal(response.status, 504);
          assert.equal((await fetch(base + '/readyz')).status, 503);
        } finally { await admin.query('ROLLBACK'); }
        // Wait for the contested row. A restarted request must not observe a late write.
        assert.equal((await admin.query('SELECT next_id FROM note_sequence FOR UPDATE')).rows[0].next_id, 4);
        assert.equal((await admin.query("SELECT 1 FROM notes WHERE body='expired write'")).rowCount, 0);
      });
      await t.test('competing writers return one conflict without replaying or retiring the service', async t => {
        const base = await serve(t, 'dispatch', undefined, {database, writers: 2});
        const update = () => fetch(base + '/api/notes/1', json('PATCH', {status: 'resolved'}));
        await admin.query('BEGIN');
        const writes = [];
        try {
          // Both UPDATEs must have taken snapshots before we release the row.
          await admin.query('SELECT id FROM notes WHERE id=1 FOR UPDATE');
          writes.push(update(), update());
          const deadline = Date.now() + 3500;
          for (;;) {
            const result = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname=current_database() AND application_name='hum' AND wait_event_type='Lock'
                AND query LIKE 'UPDATE notes SET status%'`);
            if (result.rows[0].n === 2) break;
            assert.ok(Date.now() < deadline, 'both writers should be in PostgreSQL');
            await admin.query('SELECT pg_stat_clear_snapshot()');
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        } finally { await admin.query('ROLLBACK'); }
        const replies = await Promise.all(writes);
        assert.deepEqual(replies.map(r => r.status).sort(), [204, 409]);
        assert.match((await replies.find(r => r.status === 409).json()).error, /conflict/i);
        assert.equal((await update()).status, 204);
        assert.equal((await fetch(base + '/readyz')).status, 200);
      });
      await t.test('two read connections can wait on the same table without sharing a transaction', async t => {
        const base = await serve(t, 'dispatch', undefined, {database, readers: 2});
        await admin.query('BEGIN');
        const reads = [];
        try {
          await admin.query('LOCK TABLE notes IN ACCESS EXCLUSIVE MODE');
          for (let i = 0; i < 2; i++) reads.push(fetch(base + '/api/notes').then(res => res.json()));
          const deadline = Date.now() + 3500;
          let waiting;
          do {
            const {rows} = await admin.query(`SELECT DISTINCT pid FROM pg_locks
              WHERE relation = 'public.notes'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND NOT granted AND mode = 'AccessShareLock'`);
            waiting = rows.length;
            if (waiting === 2) break;
            await new Promise(resolve => setTimeout(resolve, 20));
          } while (Date.now() < deadline);
          assert.equal(waiting, 2);
        } finally {
          await admin.query('ROLLBACK');
          const [a, b] = await Promise.all(reads);
          assert.deepEqual(a, b);
          assert.equal(a[0].status, 'open');
        }
      });
    }
    const body = 'Escalate <b>unconfirmed</b> & 50% · 雪';
    let id;
    await t.test('untrusted fields cannot choose the author or status', async t => {
      const base = await serve(t, 'dispatch', undefined, {database, readers: driver === 'PostgreSQL' ? 2 : 0});
      const api = `${base}/api/notes`;
      for (const invalid of [{body, author: 'alice'}, {body, status: 'resolved'}, {body: '  '}, {body: 'a'.repeat(181)}]) {
        assert.equal((await fetch(api, json('POST', invalid))).status, 422);
      }
      const added = await fetch(`${base}/notes`, {method: 'POST', redirect: 'manual', body: new URLSearchParams({body})});
      assert.equal(added.status, 303);
      assert.equal(added.headers.get('location'), '/');
      const notes = await (await fetch(api)).json();
      id = notes.find(note => note.body === body).id;
      assert.deepEqual(notes[0], {id, body, author: null, status: 'open'});
      assert.equal((await fetch(`${api}/${id}`, {method: 'DELETE'})).status, 409);
      assert.equal((await fetch(`${api}/${id}`, json('PATCH', {status: 'lost'}))).status, 422);
      assert.equal((await fetch(`${api}/${id}`, json('PATCH', {status: 'resolved'}))).status, 204);
    });
    await t.test('after restart a resolved note can be cleared, not reused', async t => {
      const base = await serve(t, 'dispatch', undefined, {database, readers: driver === 'PostgreSQL' ? 2 : 0});
      const api = `${base}/api/notes`;
      const page = await (await fetch(base)).text();
      assert.match(page, /Escalate &lt;b&gt;unconfirmed&lt;\/b&gt; &amp; 50%/);
      assert.equal((await fetch(`${api}/${id}`, {method: 'DELETE'})).status, 204);
      assert.equal((await fetch(`${api}/${id}`, json('PATCH', {status: 'open'}))).status, 404);
      const created = await fetch(api, json('POST', {body: 'Next watch'}));
      assert.equal(created.status, 201);
      assert.ok((await created.json()).id > id);
    });
  });
}

test('only the author or an assigned moderator may remove a resolved note', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-signatures-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const issue = user => execFileSync('./hum', ['key', user, keys], {encoding: 'utf8'}).trim();
  const alice = issue('alice'), bob = issue('bob');
  const base = `${await serve(t, 'dispatch', undefined, {keys})}/api/notes`;
  const send = (token, path, options) => fetch(base + path, {...options, headers: {
    ...options.headers, Authorization: `Bearer ${token}`, 'X-Hum-Roles': 'moderator',
  }});
  const note = await (await send(alice, '', json('POST', {body: 'Keep my signature'}))).json();
  assert.equal(note.author, 'alice');
  const route = `/${note.id}`;
  assert.equal((await send(bob, route, json('PATCH', {status: 'resolved'}))).status, 204);
  assert.equal((await send(bob, route + '?roles=moderator', {method: 'DELETE'})).status, 403);
  assert.equal((await send(alice, route, {method: 'DELETE'})).status, 204);
});
