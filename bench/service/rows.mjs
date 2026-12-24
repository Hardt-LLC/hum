// Compare the real SQLite request -> JSON path in one Node process, without
// HTTP, worker pipes or filesystem latency. Only load a trusted prior release.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fixture} from './client.mjs';

const prior = resolve(process.argv[2]);
const lock = path => JSON.parse(readFileSync(join(path, 'package-lock.json'), 'utf8'));
const current = lock('.'), baseline = lock(prior);
// pg-protocol used to be transitive only. Allow that metadata difference,
// but require its exact pin and the entire installed tree to match.
const protocol = 'pg-protocol';
assert.equal(current.packages[''].dependencies[protocol], baseline.packages['node_modules/pg-protocol'].version);
if (!Object.hasOwn(baseline.packages[''].dependencies, protocol)) delete current.packages[''].dependencies[protocol];
assert.deepEqual(current, baseline);
const steps = [{id:'notes', sql:'CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)'}];
const select = JSON.stringify(['query', 'SELECT id,body FROM notes ORDER BY id LIMIT 16', []]);
const expected = JSON.stringify(fixture);
const drivers = [];
try {
  for (const [revision, root] of [['baseline', prior], ['candidate', '.']]) {
    const {openSql} = await import(pathToFileURL(join(root, 'host/sql.mjs')));
    const db = openSql(':memory:', steps);
    drivers.push({db, revision, samples:[]});
    db.begin(false);
    for (const {id, body} of fixture) {
      assert.equal(db.request(JSON.stringify(['execute', 'INSERT INTO notes VALUES (?,?)', [id,body]])), '1');
    }
    assert.equal(db.finish(true), true);
  }
  const batch = 100;
  for (let round = 0; round < 14; round++) {
    for (const {db, samples} of drivers) {
      db.begin(true);
      assert.equal(db.request(select), expected);
      const start = performance.now();
      let bytes = 0;
      for (let i = 0; i < batch; i++) bytes += db.request(select).length;
      const ns = (performance.now() - start) * 1e6 / batch;
      assert.equal(bytes, expected.length * batch);
      assert.equal(db.finish(true), true);
      if (round >= 4) samples.push(Math.round(ns));
    }
    drivers.reverse();
  }
  for (const {revision, samples} of drivers) {
    console.log(JSON.stringify({type:'adapter', revision, scenario:'sqlite-list', rows:fixture.length,
      bytes:Buffer.byteLength(expected), queries_per_batch:batch, ns_per_query:samples}));
  }
} finally { for (const {db} of drivers) db.close(); }
