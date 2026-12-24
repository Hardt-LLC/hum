import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrationStatus, openDatabase } from '../host/database.mjs';

const target = process.env.HUM_TEST_POSTGRES;
const notes = {id:'notes', sql:'CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL UNIQUE)'};
const seed = {id:'seed', sql:"INSERT INTO notes VALUES (1, 'first')"};
const call = (db, mode, sql, params = []) => db.request(JSON.stringify([mode, sql, params])).then(JSON.parse);
const write = (db, id, body) => call(db, 'execute', 'INSERT INTO notes(id,body) VALUES (?,?)', [id, body]);
const list = db => call(db, 'query', 'SELECT id,body FROM notes ORDER BY id');

test('unsafe connection options fail without including credentials', async () => {
  for (const url of ['postgres://user:private-secret@remote.invalid/app?sslmode=disable',
    'postgresql://user:private-secret@localhost/app?host=remote.invalid',
    'postgresql://:private-secret@localhost/app',
    'postgres://user:private-secret@localhost/app?options=-csearch_path=other']) {
    await assert.rejects(openDatabase(url, []), {message:'Could not open or migrate SQL database'});
    await assert.rejects(migrationStatus(url, []), {message:'Could not inspect SQL migration history'});
  }
});

test('PostgreSQL router on a dedicated disposable database', {skip:!target && 'set HUM_TEST_POSTGRES to an empty disposable PostgreSQL database'}, async t => {
  const {Client} = await import('pg');
  const admin = new Client({connectionString:target});
  await admin.connect();
  t.after(() => admin.end());
  // Never reset a pre-existing application DB to make the test pass.
  const {rows} = await admin.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
  assert.equal(rows.length, 0, 'A disposable database with an empty public schema is required');
  try {
    assert.equal(await migrationStatus(target, [notes, seed]), 0);
    assert.equal((await admin.query("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace")).rowCount, 0);
    await admin.query('CREATE TABLE foreign_data (original integer)');
    await assert.rejects(openDatabase(target, [notes]));
    await assert.rejects(migrationStatus(target, [notes]));
    await admin.query('DROP TABLE foreign_data');

    await assert.rejects(openDatabase(target, [notes, seed, {...seed, id:'duplicate'}]));
    const opens = await Promise.all([openDatabase(target, [notes, seed]), openDatabase(target, [notes, seed])]);
    const [db, observer] = opens;
    const suffix = {id:'more', sql:"INSERT INTO notes VALUES (19, 'not yet')"};
    assert.equal(await migrationStatus(target, [notes, seed, suffix]), 2);
    await assert.rejects(migrationStatus(target, [notes, {...seed, sql:seed.sql + ' '}]));
    const memo = "Ben's ?; — 雪\n";
    try {
      await db.begin(false);
      assert.equal(await write(db, 2, memo), 1);
      await observer.begin(true);
      assert.deepEqual(await list(observer), [{id:1, body:'first'}]);
      assert.equal(await db.finish(true), true);
      assert.deepEqual(await list(observer), [{id:1, body:'first'}]);
      assert.equal(await observer.finish(true), true);
      await observer.begin(true);
      assert.deepEqual(await list(observer), [{id:1,body:'first'}, {id:2,body:memo}]);
      assert.deepEqual(await call(observer, 'query', "SELECT '?' AS mark, ? AS n, ? AS missing, 'it''s ?' AS quote;", [7, null]),
        [{mark:'?', n:7, missing:null, quote:"it's ?"}]);
      assert.deepEqual(await call(observer, 'query', 'SELECT 3 AS __proto__'), [JSON.parse('{"__proto__":3}')]);
      assert.deepEqual(await call(observer, 'query', 'SELECT body AS __proto__, NULLIF(id,2) AS n FROM notes ORDER BY id'),
        [{['__proto__']:'first', n:1}, {['__proto__']:memo, n:null}]);
      for (const n of [1, 4294967295, 'first', null, 2]) {
        assert.deepEqual(await call(observer, 'query', 'SELECT ? AS value', [n]), [{value:n}]);
      }
      assert.deepEqual(await call(observer, 'query', "SELECT repeat('x', ?) AS body, ? AS wide FROM notes JOIN (SELECT 1 AS id) AS q ON notes.id=q.id", [3, 4294967295]),
        [{body:'xxx', wide:4294967295}]);
      assert.deepEqual(await call(observer, 'query', 'SELECT CAST(1.25 AS REAL) AS one, CAST(2.5 AS DOUBLE PRECISION) AS two'),
        [{one:1.25, two:2.5}]);
      assert.deepEqual(await call(observer, 'query', 'SELECT body FROM notes WHERE id = ?', [99]), []);
      assert.equal(await write(observer, 9, 'blocked'), null);
      assert.equal(await observer.finish(true), false);
      // A late encoding failure must invalidate the entire result and drain
      // through ReadyForQuery. The session is usable on the next request.
      const varied = 'SELECT id, CASE WHEN id = 2 THEN repeat(?, ?) ELSE body END AS body FROM notes ORDER BY id';
      const prefix = '雪\n"';
      const width = Math.floor((65536 - Buffer.byteLength(JSON.stringify([{id:1,body:'first'}, {id:2,body:''}]))) / 7);
      for (const n of [width, width + 1, 1]) {
        await observer.begin(true);
        const rows = await call(observer, 'query', varied, [prefix, n]);
        assert.deepEqual(rows, n > width ? null : [{id:1,body:'first'}, {id:2,body:prefix.repeat(n)}]);
        assert.equal(await observer.finish(true), n <= width);
      }
      for (const [mode, sql, args] of [
        ['query','SELECT ?1',[2]], ['query','SELECT $1',[2]], ['query','SELECT 1; SELECT 2'],
        ['query','SELECT ? AS value',[]], ['query','SELECT ? AS value',[1, 2]],
        ['execute','SELECT ? AS value',[1]], ['query','INSERT INTO notes(id,body) VALUES (?,?)',[4,'mismatch']],
        ['query',"SELECT E'escaped'"], ['query','SELECT 1 /* comment */'], ['query','SELECT * FROM hum_migrations'],
        ['query','SELECT 1 INTO transient'], ['query',"SELECT set_config('search_path','pg_catalog',false)"],
        ['execute','DELETE FROM hum_migrations'], ['execute','DELETE FROM notes RETURNING id'],
        ['query','SELECT 1 AS id, 2 AS id WHERE FALSE'], ['query','SELECT CAST(9007199254740992 AS BIGINT) AS n'],
        ['query','SELECT CAST(0.1 AS NUMERIC) AS n'], ['query','SELECT TRUE AS n'], ['query','SELECT TRUE AS n WHERE FALSE'],
        ['query','SELECT CAST(\'NaN\' AS DOUBLE PRECISION) AS n'], ['query',"SELECT repeat('a',65536) AS body"],
        ['query','SELECT ? AS a',[true]], ['query','SELECT ? AS a',["a\0b"]],
      ]) {
        await db.begin(false);
        assert.equal(await write(db, 3, 'must roll back'), 1);
        assert.equal(await call(db, mode, sql, args), null, sql);
        assert.equal(await list(db), null);
        assert.equal(await db.finish(true), false);
      }
      await t.test('malformed completion tags poison the write even at ReadyForQuery', async t => {
        const {Query} = await import('pg');
        // Corrupt just the next command acknowledgement on this submission.
        // The server really performs the write; only ROLLBACK can undo it.
        function corruptNextTag() {
          const submit = Query.prototype.submit;
          t.mock.method(Query.prototype, 'submit', function (connection) {
            connection.prependOnceListener('commandComplete', message => { message.text += ' 7'; });
            return submit.call(this, connection);
          }, {times:1});
        }
        for (const opening of [true, false]) {
          db.begin(false);
          if (!opening) assert.deepEqual(await list(db), [{id:1,body:'first'}, {id:2,body:memo}]);
          corruptNextTag(); // BEGIN, or INSERT after a valid BEGIN/SELECT
          assert.equal(await write(db, 3, 'unacknowledged'), null);
          assert.equal(await db.finish(true), false);
          observer.begin(true);
          assert.deepEqual(await list(observer), [{id:1,body:'first'}, {id:2,body:memo}]);
          assert.equal(await observer.finish(true), true);
        }
      });
      const batch = statements => db.request(JSON.stringify(['batch', statements])).then(JSON.parse);
      const add = ['INSERT INTO notes VALUES (?,?)', [3, 'third']];
      const remove = ['DELETE FROM notes WHERE id = ?', [3]];
      await db.begin(false);
      assert.deepEqual(await batch([add]), [1]);
      assert.deepEqual(await batch([remove]), [1]);
      assert.deepEqual(await batch([remove]), [0]);
      assert.equal(await db.finish(false), false);
      await db.begin(false);
      assert.deepEqual(await batch([remove, add, ['UPDATE notes SET body = ? WHERE id = ?', [memo + '3', 3]]]), [0,1,1]);
      assert.equal((await list(db))[2].body, memo + '3');
      assert.deepEqual(await batch([remove, remove]), [1,0]);
      assert.equal(await db.finish(true), true);
      for (const group of [[add, add, remove], [add, ['UPDATE missing SET n = 1', []]], [add, ['COMMIT', []]],
        [add, ['DELETE FROM notes RETURNING id', []]], [add, ['UPDATE notes SET id = ?', [true]]]]) {
        await db.begin(false);
        assert.equal(await batch(group), null);
        assert.equal(await db.finish(true), false);
        await db.begin(true);
        assert.deepEqual(await list(db), [{id:1,body:'first'}, {id:2,body:memo}]);
        assert.equal(await batch([add]), null);
        assert.equal(await db.finish(true), false);
      }
      await db.begin(false);
      for (let n = 0; n < 127; n++) assert.equal(await call(db, 'execute', ...remove), 0);
      assert.equal(await batch([add, remove]), null);
      assert.equal(await db.finish(true), false);
      // A rejected first statement must leave neither an aborted transaction
      // nor a phantom prepared plan on the session used by the next request.
      for (let i = 0; i < 2; i++) {
        await db.begin(false);
        assert.equal(await call(db, 'query', 'SELECT absent FROM notes'), null);
        assert.equal(await db.finish(true), false);
        await db.begin(false);
        assert.equal(await write(db, 3, 'first'), null);
        assert.equal(await db.finish(true), false);
        await db.begin(true);
        assert.equal(await write(db, 3, 'blocked'), null);
        assert.equal(await db.finish(true), false);
        await db.begin(false);
        assert.equal(await write(db, 3, 'declined'), 1);
        assert.equal(await db.finish(false), false);
        await db.begin(true);
        assert.deepEqual(await list(db), [{id:1,body:'first'}, {id:2,body:memo}]);
        assert.equal(await db.finish(true), true);
      }
      // A typed 'now' literal is resolved at Parse, not Execute. It must
      // follow the current transaction even on a long-lived connection.
      for (let i = 0; i < 2; i++) {
        await db.begin(true);
        const [stamp] = await call(db, 'query', "SELECT CAST(CAST('now' AS TIMESTAMP) AS TEXT) AS parsed, CAST(CAST(CURRENT_TIMESTAMP AS TIMESTAMP) AS TEXT) AS actual");
        assert.equal(stamp.parsed, stamp.actual);
        assert.equal(await db.finish(true), true);
      }
      const all = 'SELECT * FROM notes WHERE id = 1', byId = 'SELECT * FROM notes WHERE id = ?';
      await observer.begin(true);
      assert.deepEqual(await call(observer, 'query', all), [{id:1,body:'first'}]);
      assert.deepEqual(await call(observer, 'query', byId, [2]), [{id:2,body:memo}]);
      assert.equal(await observer.finish(true), true);
      await admin.query('ALTER TABLE notes ADD COLUMN extra INTEGER DEFAULT 7');
      await observer.begin(true);
      assert.equal(await call(observer, 'query', all), null);
      assert.equal(await observer.finish(true), false);
      await observer.begin(true);
      assert.deepEqual(await call(observer, 'query', all), [{id:1,body:'first',extra:7}]);
      assert.deepEqual(await call(observer, 'query', byId, [2]), [{id:2,body:memo,extra:7}]);
      assert.equal(await observer.finish(true), true);
      await admin.query('ALTER TABLE notes DROP COLUMN extra');
      // A named Parse would keep decoding text as an integer after the ALTER.
      await admin.query('ALTER TABLE notes ADD COLUMN code INTEGER');
      const setCode = 'UPDATE notes SET code = ? WHERE id = ?';
      await db.begin(false);
      assert.equal(await call(db, 'execute', setCode, [null, 1]), 1);
      assert.equal(await db.finish(true), true);
      await admin.query('ALTER TABLE notes ALTER COLUMN code TYPE text');
      await db.begin(false);
      assert.equal(await call(db, 'execute', setCode, ['007', 1]), 1);
      assert.equal(await db.finish(true), true);
      assert.deepEqual((await admin.query('SELECT code FROM notes WHERE id=1')).rows, [{code:'007'}]);
      await admin.query('ALTER TABLE notes DROP COLUMN code');
      // Write skew is detected at COMMIT even though both UPDATEs succeeded.
      await db.begin(false);
      await observer.begin(false);
      await Promise.all([list(db), list(observer)]);
      assert.equal(await call(db, 'execute', 'UPDATE notes SET body=body WHERE id=1'), 1);
      assert.equal(await call(observer, 'execute', 'UPDATE notes SET body=body WHERE id=2'), 1);
      assert.equal(await db.finish(true), true);
      assert.equal(await observer.finish(true), false);
      assert.equal(observer.conflicted, true);
      await observer.begin(true);
      assert.deepEqual(await list(observer), [{id:1,body:'first'}, {id:2,body:memo}]);
      assert.equal(await observer.finish(true), true);
      assert.equal(observer.conflicted, false);
      await db.begin(false);
      assert.equal(await write(db, 3, 'uncommitted'), 1);
    } finally { await db.close(); await observer.close(); }

    await t.test('a rejected BEGIN skips the warm write instead of autocommitting it', async t => {
      let session;
      const connect = Client.prototype.connect;
      t.mock.method(Client.prototype, 'connect', function (...args) {
        session = this;
        return connect.apply(this, args);
      }, {times:1});
      const db = await openDatabase(target, [notes, seed]);
      try {
        db.begin(false);
        assert.equal(await write(db, 3, 'warm'), 1);
        assert.equal(await db.finish(false), false);
        await session.query('DEALLOCATE hum_write');
        db.begin(false);
        assert.equal(await write(db, 3, 'must not autocommit'), null);
        assert.equal(await db.finish(true), false);
        assert.equal((await admin.query('SELECT id FROM notes WHERE id = 3')).rowCount, 0);
      } finally { await db.close(); }
    });

    for (const steps of [[seed, notes], [notes], [notes, {...seed, sql:seed.sql + ' '}],
      [notes, seed, {id:'index', sql:'CREATE INDEX by_body ON notes(body)'}, {id:'broken', sql:'DROP TABLE absent'}]]) {
      await assert.rejects(openDatabase(target, steps));
    }
    const steps = [notes, seed, {id:'index', sql:'CREATE INDEX by_body ON notes(body)'},
      {id:'links', sql:'CREATE TABLE links(parent INTEGER REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED)'}];
    const deferred = await openDatabase(target, steps);
    try {
      await deferred.begin(false);
      assert.equal(await call(deferred, 'execute', 'INSERT INTO links VALUES (?)', [37]), 1);
      await assert.rejects(deferred.finish(true), {message:'SQL transaction could not finish'});
    } finally { await deferred.close(); }
    // An out-of-budget wire frame must stop at the socket, not inside pg's text decoder.
    const oversized = await openDatabase(target, steps);
    try {
      await oversized.begin(false);
      assert.equal(await write(oversized, 3, 'must not persist'), 1);
      assert.equal(await call(oversized, 'query', "SELECT repeat('x',524288) AS body"), null);
      await assert.rejects(oversized.finish(true), /could not finish/);
    } finally { await oversized.close(); }
    const previous = process.env.PGREPLICATION;
    let reopened;
    try {
      process.env.PGREPLICATION = 'true';
      reopened = await openDatabase(target, steps);
    } finally {
      if (previous === undefined) delete process.env.PGREPLICATION;
      else process.env.PGREPLICATION = previous;
    }
    try {
      await reopened.begin(true);
      assert.deepEqual(await list(reopened), [{id:1,body:'first'}, {id:2,body:memo}]);
      for (let i = 1; i < 128; i++) assert.deepEqual(await call(reopened, 'query', 'SELECT 1 AS n'), [{n:1}]);
      assert.equal(await list(reopened), null);
      assert.equal(await reopened.finish(true), false);
      await reopened.begin(false);
      assert.deepEqual(await call(reopened, 'query', 'SELECT parent FROM links'), []);
      assert.equal(await call(reopened, 'execute', 'INSERT INTO notes (id,body) VALUES (?,?) ON CONFLICT (id) DO NOTHING', [1,'other']), 0);
      assert.equal(await write(reopened, 3, 'declined'), 1);
      assert.equal(await reopened.finish(false), false);
      await admin.query("INSERT INTO notes SELECT n, 'note ' || n FROM generate_series(3, 257) AS n");
      await reopened.begin(true);
      assert.equal(await list(reopened), null);
      assert.equal(await reopened.finish(true), false);
    } finally { await reopened.close(); }
    // The old worker can reopen on either side of this atomic expansion, but
    // neither a partial expansion nor an edited or undeclared future is valid.
    const reviewed = [...steps, {id:'note-label', sql:'ALTER TABLE notes ADD COLUMN label TEXT'},
      {id:'label-index', sql:'CREATE INDEX idx_note_label ON notes(label)'}];
    const old = () => openDatabase(target, steps, undefined, undefined, reviewed);
    const running = await old();
    try {
      assert.equal(await migrationStatus(target, steps, reviewed), steps.length);
      await (await openDatabase(target, reviewed.slice(0, -1))).close();
      await assert.rejects(old());
      await assert.rejects(migrationStatus(target, steps, reviewed));
      await (await openDatabase(target, reviewed)).close();
      running.begin(false);
      assert.equal(await write(running, 309, 'old connection across expand'), 1);
      assert.equal(await running.finish(true), true);
    } finally { await running.close(); }
    await assert.rejects(openDatabase(target, steps));
    await assert.rejects(openDatabase(target, steps, undefined, undefined,
      [...reviewed.slice(0, -1), {...reviewed.at(-1), sql:reviewed.at(-1).sql + ' '}]));
    assert.equal(await migrationStatus(target, steps, reviewed), reviewed.length);
    const rolledBack = await old();
    try {
      rolledBack.begin(false);
      assert.equal(await write(rolledBack, 310, 'old writer after expand'), 1);
      assert.equal(await rolledBack.finish(true), true);
      assert.deepEqual((await admin.query('SELECT label FROM notes WHERE id=310')).rows, [{label:null}]);
    } finally { await rolledBack.close(); }
    const later = [...reviewed, {id:'unreviewed', sql:'CREATE INDEX idx_more ON notes(label,id)'}];
    await (await openDatabase(target, later)).close();
    await assert.rejects(old());
    await admin.query('ALTER TABLE public.hum_migrations ADD COLUMN unexpected integer');
    await assert.rejects(migrationStatus(target, later));
    await assert.rejects(openDatabase(target, later).then(db => db.close()));
  } finally {
    await admin.query('DROP TABLE IF EXISTS public.foreign_data, public.links, public.notes, public.hum_migrations');
  }
});
