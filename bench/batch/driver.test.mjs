import assert from 'node:assert/strict';
import test from 'node:test';
import {checkFixture, checkLocks, checkSessions, schedule} from './driver.mjs';

test('each measured case occupies each position and follows every other case once', () => {
  const positions = new Map(), pairs = new Set();
  const trials = schedule('run');
  for (let i = 0; i < trials.length; i++) {
    const {round, position, method, pool} = trials[i];
    const key = `${pool}/${method}`;
    assert.equal(round, 1 + Math.floor(i / 6));
    assert.equal(position, 1 + i % 6);
    if (!positions.has(key)) positions.set(key, new Set());
    positions.get(key).add(position);
    if (position > 1) pairs.add(`${trials[i-1].pool}/${trials[i-1].method} -> ${key}`);
  }
  assert.equal(trials.length, 36);
  assert.equal(positions.size, 6);
  for (const p of positions.values()) assert.equal(p.size, 6);
  assert.equal(pairs.size, 30);
  assert.deepEqual(new Set(schedule('smoke').map(x => `${x.pool}/${x.method}`)), new Set(positions.keys()));
});

test('audit checks individual increments, unused keys, lane boundaries and complete row set', () => {
  const rows = [1,2,3,4,0,0,0,0,1,2,3,4,0,0,0,0].map((value, i) => ({id:i+1, value}));
  checkFixture(rows, 2, 8, 2);
  for (const i of [0, 3, 5, 8, 15]) {
    const corrupted = rows.map(row => ({...row}));
    corrupted[i].value++;
    assert.throws(() => checkFixture(corrupted, 2, 8, 2));
  }
  assert.throws(() => checkFixture(rows.slice(1), 2, 8, 2));
  assert.throws(() => checkFixture([rows[0], ...rows.slice(0,-1)], 2, 8, 2));
});

const session = (role, local = true) => ({application_name:`hum-native-${role}`, usename:'bench', local});
const lock = (role, write) => ({...session(role), mode:write ? 'RowExclusiveLock' : 'AccessShareLock'});
test('elastic budget rejects mislabeled, extra and network sessions even when idle', () => {
  const sessions = ['writer', 'reader', 'flex', 'flex'].map(r => session(r));
  checkSessions(sessions, 'elastic');
  for (const wrong of [session('writer'), session('reader'), session('flex', false)]) {
    assert.throws(() => checkSessions([wrong, ...sessions.slice(0,3)], 'elastic'));
  }
  assert.throws(() => checkSessions([...sessions, session('flex')], 'elastic'));
});

test('under pressure flex sessions write, while the last reader stays reserved', () => {
  const locks = [lock('writer',true), lock('flex',true), lock('flex',true), lock('reader',false)];
  checkLocks(locks, 'elastic');
  assert.throws(() => checkLocks([lock('reader',true), ...locks.slice(0,3)], 'elastic'));
  assert.throws(() => checkLocks([lock('flex',false), ...locks.slice(0,2), locks[3]], 'elastic'));
  assert.throws(() => checkLocks(locks, 'strict'));
  assert.throws(() => checkLocks(locks, 'elastic', 'read'));
  const reads = [lock('writer',true), lock('flex',false), lock('flex',false), lock('reader',false)];
  assert.deepEqual(checkLocks(reads, 'elastic', 'read'), {writers:1, readers:3});
});
