import test from 'node:test';
import assert from 'node:assert/strict';
import {intervals, sample, validHandoffs, walDelta} from './diagnose.mjs';

const header = {'server-timing':'pool;dur=0.080, sql;dur=0.005, commit;dur=0.004, app;dur=0.001'};
test('a handoff is part of acquisition, never another server stage', () => {
  const reply = extra => sample('delete', 300, 100, {...header, ...extra});
  assert.deepEqual(reply({'hum-pool-handoff-us':'23'}), {op:'delete', start_us:300, client_us:100,
    pool_us:80, handoff_us:23, sql_us:5, commit_us:4, app_us:1, outside_us:10});
  assert.equal(reply({}).handoff_us, null);
  assert.equal(reply({'hum-pool-handoff-us':'0'}).handoff_us, 0);
  for (const value of ['81','-1','1.5','1, 1','']) assert.throws(() => reply({'hum-pool-handoff-us':value}));
  assert.throws(() => sample('create', 300, 60, header));
});

test('only the reference predates handoff timing; short runs may see no contention', () => {
  const queued = {read:{handoffs:0}, update:{handoffs:3}};
  const idle = {read:{handoffs:0}, update:{handoffs:0}};
  for (const lane of ['baseline', 'inferred', 'typed']) {
    assert.equal(validHandoffs(lane, 'measure', queued), true);
    assert.equal(validHandoffs(lane, 'measure', idle), false);
    assert.equal(validHandoffs(lane, 'smoke', idle), true);
    assert.equal(validHandoffs(lane, 'smoke', queued), true);
  }
  for (const profile of ['measure', 'smoke']) {
    assert.equal(validHandoffs('reference', profile, idle), true);
    assert.equal(validHandoffs('reference', profile, queued), false);
  }
});

test('intervals keep the original slow request and separate per-thread runqueue growth from WAL observations', () => {
  const slow = sample('read-updated', 1, 250, header);
  const reads = [slow, sample('update', 110, 110, header)];
  const ticks = [
    {at_us:0, app_ns:800, client_ns:90},
    {at_us:200, app_ns:5800, client_ns:1090, wait:'IO:WalSync'},
    {at_us:260, app_ns:6800, client_ns:1090, wait:'LWLock:WALWrite'},
    {at_us:280, app_ns:6800, client_ns:1090, wait:'IO:WalWrite'},
    {at_us:300, app_ns:6800, client_ns:1090, wait:null},
  ];
  const {windows, sync_samples} = intervals(ticks, reads);
  assert.equal(sync_samples, 1);
  assert.deepEqual(windows.map(w => [w.requests,w.app_runqueue_us,w.client_runqueue_us,w.wait]),
    [[0,5,1,'IO:WalSync'],[2,1,0,'LWLock:WALWrite'],[0,0,0,'IO:WalWrite'],[0,0,0,null]]);
  assert.equal(windows[1].slowest, slow);
  assert.throws(() => intervals(ticks.slice(0, 2), reads));
  assert.throws(() => intervals([ticks[1], {...ticks[2],app_ns:0}], []));
});

test('WAL counters are cluster deltas, not request-local latency or a sample across a reset', () => {
  const before = {reset:'1', writes:12, syncs:6, write_us:310, sync_us:490};
  const after = {reset:'1', writes:17, syncs:10, write_us:461, sync_us:1234};
  assert.deepEqual(walDelta(before, after), {writes:5, syncs:4, write_us:151, sync_us:744});
  for (const bad of [{reset:'2'}, {syncs:5}, {write_us:null}, {writes:NaN}]) assert.throws(() => walDelta(before, {...after, ...bad}));
  assert.throws(() => walDelta({...before, reset:null}, {...after, reset:null}));
});
