// Run only against an isolated PostgreSQL 17 cluster. The HTTP driver, fixtures,
// role probes and final row audit are the same as in the uninstrumented pairs.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {batch, exchange, nativePhases, prepare, splitBudget, tcpBudget, verifyRows} from './client.mjs';

export function sample(op, start_us, client_us, headers) {
  const [, pool_us, sql_us, commit_us, app_us] = nativePhases(headers['server-timing']);
  const raw = headers['hum-pool-handoff-us'];
  const handoff_us = raw === undefined ? null : Number(raw);
  if (raw !== undefined) assert.ok(/^\d+$/.test(raw) && handoff_us <= pool_us, 'Handoff must be inside checkout');
  const rest = client_us - pool_us - sql_us - commit_us - app_us;
  assert.ok(Number.isSafeInteger(rest) && rest >= -2, 'Server time exceeds the request interval');
  return {op, start_us, client_us, pool_us, handoff_us, sql_us, commit_us, app_us, outside_us:Math.max(0,rest)};
}

function delta(a, b) {
  assert.ok(Number.isSafeInteger(a) && a >= 0 && Number.isSafeInteger(b) && b >= a, 'Missing or decreasing counter');
  return b - a;
}

export function walDelta(before, after) {
  assert.ok(typeof before.reset === 'string' && before.reset, 'Missing WAL reset timestamp');
  assert.equal(after.reset, before.reset, 'WAL counters reset during observation');
  return Object.fromEntries(['writes','syncs','write_us','sync_us'].map(k => [k, delta(before[k],after[k])]));
}

// A completion belongs to one interval only. Retain the entire slowest request
// instead of adding unrelated percentiles or assigning a WAL sample to a write.
export function intervals(ticks, replies) {
  const end = r => r.start_us + r.client_us;
  replies.sort((a,b) => end(a) - end(b));
  const windows = [];
  let index = 0, sync_samples = 0;
  for (let i=1; i<ticks.length; i++) {
    const a = ticks[i-1], b = ticks[i], first = index;
    if (b.wait === 'IO:WalSync') sync_samples++;
    let slowest = null;
    while (index < replies.length && end(replies[index]) <= b.at_us) {
      const r = replies[index++];
      if (!slowest || r.client_us > slowest.client_us) slowest = r;
    }
    windows.push({until_us:b.at_us, span_us:delta(a.at_us,b.at_us), requests:index-first, slowest,
      wait:b.wait, probe_us:b.probe_us, app_runqueue_us:delta(a.app_ns,b.app_ns)/1000,
      client_runqueue_us:delta(a.client_ns,b.client_ns)/1000});
  }
  assert.equal(index, replies.length, 'Incomplete scheduler coverage');
  return {windows, sync_samples};
}

function runqueue(path) {
  const [cpu, waiting, slices] = readFileSync(`${path}/schedstat`, 'utf8').trim().split(/\s+/).map(Number);
  assert.ok([cpu,waiting,slices].every(n => Number.isSafeInteger(n) && n >= 0) && slices > 0, 'Linux schedstat unavailable');
  return waiting;
}

// PostgreSQL can hold local stats past the end of a batch. Observe the last
// DELETE in pg_stat_user_tables before taking either cluster snapshot. An idle
// writer can flush pending stats on a later transaction; the probe matches no
// rows and rolls back. It never repeats a measured operation.
async function wal(db, deletes) {
  for (let i=0; i<5; i++) {
    const {rows:[{n}]} = await db.query("SELECT n_tup_del::int AS n FROM pg_stat_user_tables WHERE relid='notes'::regclass");
    assert.ok(n <= deletes, 'Unexpected deletes in diagnostic database');
    if (n === deletes) {
      const {rows:[stats]} = await db.query(`SELECT stats_reset::text AS reset, wal_write::int AS writes,
        wal_sync::int AS syncs, round(1000*wal_write_time)::int AS write_us,
        round(1000*wal_sync_time)::int AS sync_us FROM pg_stat_wal`);
      return stats;
    }
    await delay(1050);
    await exchange(false, 'PATCH', '/notes/901', 404, {draft:{body:'absent'}, check() {}});
  }
  throw new Error('PostgreSQL did not publish the final delete count');
}

async function observe(db, writer, units) {
  const tasks = readdirSync('/proc/1/task').map(id => `/proc/1/task/${id}`);
  assert.ok(tasks.length >= 8, 'Expected the listener PID namespace');
  const start = performance.now();
  const clock = () => Math.round((performance.now()-start)*1000);
  const tick = () => ({app_ns:tasks.reduce((sum,path) => sum + runqueue(path),0), client_ns:runqueue('/proc/self'), at_us:clock()});
  const ticks = [tick()], replies = [];
  let done = false;
  async function monitor() {
    do {
      const at = clock();
      const {rows:[row]} = await db.query({name:'writer-wait', text:`SELECT wait_event_type || ':' || wait_event AS wait
        FROM pg_stat_activity WHERE pid=$1 AND application_name='hum-native-writer'`, values:[writer]});
      assert.ok(row, 'Writer session disappeared');
      ticks.push({wait:row.wait, probe_us:clock()-at, ...tick()});
      if (!done) await delay(5);
    } while (!done);
  }
  const collect = (op, at, elapsed, headers) => replies.push(sample(op,Math.round((at-start)*1000),Math.round(elapsed),headers));
  const [result] = await Promise.all([
    batch('postgres-crud', units, 8, true, 0, false, false, collect).finally(() => { done = true; }), monitor(),
  ]);
  ticks.push({...tick(), wait:null, probe_us:null});
  assert.equal(replies.length, 6*units);
  const {windows, sync_samples} = intervals(ticks,replies);
  const operations = {};
  const p95 = values => values.sort((a,b) => a-b)[Math.ceil(values.length*.95)-1];
  for (const [op, stats] of Object.entries(result.operations)) {
    const rows = replies.filter(r => r.op === op);
    assert.equal(rows.length,units);
    const grants = rows.filter(r => r.handoff_us !== null);
    operations[op] = {requests:rows.length, client_p95_us:Math.round(stats.p95_us), handoffs:grants.length,
      handoff_p95_us:grants.length ? p95(grants.map(r => r.handoff_us)) : null,
      before_handoff_p95_us:grants.length ? p95(grants.map(r => r.pool_us - r.handoff_us)) : null,
      app_p95_us:p95(rows.map(r => r.app_us)),
      pool_p95_us:p95(rows.map(r => r.pool_us)), commit_p95_us:p95(rows.map(r => r.commit_us)),
      sql_p95_us:p95(rows.map(r => r.sql_us)), outside_p95_us:p95(rows.map(r => r.outside_us))};
  }
  return {operations, windows, tasks:tasks.length, sync_samples,
    app_runqueue_us:delta(ticks[0].app_ns,ticks.at(-1).app_ns)/1000,
    client_runqueue_us:delta(ticks[0].client_ns,ticks.at(-1).client_ns)/1000};
}

export function validHandoffs(lane, profile, operations) {
  const observed = Object.values(operations).some(op => op.handoffs > 0);
  // The pinned reference predates the header. The rolling baseline now emits it.
  return lane === 'reference' ? !observed : profile === 'smoke' || observed;
}

async function main() {
  const {Client} = await import('pg');
  const [profile, round, position, lane, app_sha256] = process.argv.slice(2);
  const [warm, units] = profile === 'smoke' ? [8,16] : [256,2048];
  const db = new Client({host:'127.0.0.1', user:'bench', database:'native'});
  await db.connect();
  try {
    const {rows:[settings]} = await db.query(`SELECT current_setting('fsync') AS fsync,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('wal_sync_method') AS wal_sync_method,
      current_setting('track_wal_io_timing') AS track_wal_io_timing`);
    assert.deepEqual(settings,{fsync:'on', synchronous_commit:'on', wal_sync_method:'fdatasync', track_wal_io_timing:'on'});
    await prepare(db);
    const budget = await tcpBudget(db,true);
    const sessions = async () => (await db.query(`SELECT pid, application_name, client_addr IS NULL AS local FROM pg_stat_activity
      WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid() ORDER BY pid`)).rows;
    const initial = await sessions();
    splitBudget(initial,'tcp');
    await batch('postgres-crud', warm, 8, false);
    await verifyRows(db);
    const before = await wal(db,1+warm);
    const result = await observe(db,initial.find(s => s.application_name === 'hum-native-writer').pid,units);
    const counters = walDelta(before,await wal(db,1+warm+units));
    assert.ok(validHandoffs(lane, profile, result.operations),
      lane === 'reference' ? 'Unexpected handoff header from reference' : `No handoffs observed under load on ${lane}`);
    assert.ok(counters.syncs > 0 && counters.writes > 0, 'No durable WAL sample');
    await verifyRows(db);
    assert.deepEqual(await sessions(),initial);
    console.log(JSON.stringify({profile, round:+round, position:+position, lane, app_sha256, clients:8,
      warmup_units:warm, measured_units:units, ...budget, settings, wal:counters, ...result}));
  } finally { await db.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
