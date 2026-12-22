import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import http from 'node:http';
import {cpus, release} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {exchange, nativeTiming, summary} from '../service/client.mjs';

const pools = {
  strict: {writer:1, reader:3, flex:0},
  elastic: {writer:1, reader:1, flex:2},
  fixed: {writer:3, reader:1, flex:0},
};
const writeOnly = 'four-counter-updates', mixed = 'mixed-read-write';
const profiles = {
  smoke: {rounds:1, workloads:{
    [writeOnly]:{clients:4, warmup_requests:4, measured_requests:16},
    [mixed]:{clients:8, warmup_requests:16, measured_requests:16},
  }},
  run: {rounds:6, workloads:{
    [writeOnly]:{clients:8, warmup_requests:64, measured_requests:1024},
    [mixed]:{clients:16, warmup_requests:64, measured_requests:1024},
  }},
};
const width = 4, stride = 2048;
const print = data => console.log(JSON.stringify(data));
const agent = () => new http.Agent({keepAlive:true, maxSockets:1});
const readProbe = a => exchange(a, 'GET', '/probe', 200, {type:'application/json', check:t => assert.deepEqual(JSON.parse(t), [])});
const rollback = (a, path) => exchange(a, 'POST', path, 409, {
  type:'application/json', check:t => assert.equal(JSON.parse(t).error, 'Missing counter'),
});

export function schedule(profile) {
  const cases = Object.keys(pools).flatMap(pool => ['execute','execute_batch'].map(method => ({pool, method})));
  // Balanced Latin square: all six positions and all 30 directed adjacent pairs.
  const rotation = Array.from({length:profiles[profile].rounds}, (_, r) => [0,1,5,2,4,3].map((k,p) => ({
    round:r+1, position:p+1, ...cases[(k+r)%cases.length],
  }))).flat();
  return Object.keys(profiles[profile].workloads).flatMap(workload => rotation.map(entry => ({workload,...entry})));
}

function counts(rows) {
  const result = {writer:0, reader:0, flex:0};
  for (const {application_name, local, usename} of rows) {
    assert.equal(local, true, 'Unexpected TCP session');
    assert.equal(usename, 'bench', 'Unexpected login');
    const role = /^hum-native-(writer|reader|flex)$/.exec(application_name)?.[1];
    assert.ok(role, `Unexpected application_name ${application_name}`);
    result[role]++;
  }
  return result;
}
export function checkSessions(rows, pool) {
  const observed = counts(rows);
  assert.deepEqual(observed, pools[pool], 'Wrong four-session budget');
  return observed;
}
export function checkLocks(rows, pool, first = 'write') {
  const observed = checkSessions(rows, pool);
  for (const {mode, application_name:name} of rows) {
    const writer = name === 'hum-native-writer' || (name === 'hum-native-flex' && first === 'write');
    assert.equal(mode, writer ? 'RowExclusiveLock' : 'AccessShareLock', `Unexpected use of ${name}`);
  }
  return {writers:observed.writer + (first === 'write' ? observed.flex : 0),
    readers:observed.reader + (first === 'read' ? observed.flex : 0)};
}
export function checkFixture(rows, clients, laneSize, completed) {
  assert.equal(rows.length, clients * laneSize, 'Missing or extra counter');
  assert.equal(completed % clients, 0);
  const changed = width * completed / clients;
  assert.ok(changed <= laneSize);
  for (let i = 0; i < rows.length; i++) {
    const offset = i % laneSize;
    const value = offset < changed ? offset % width + 1 : 0;
    if (rows[i].id !== i+1 || rows[i].value !== value) {
      assert.fail(`Expected counter ${i+1} = ${value}; found ${JSON.stringify(rows[i])}`);
    }
  }
}

// Writes touch each quartet exactly once. A read racing its writer may see
// either generation, but all four rows must belong to the same generation.
export function checkSnapshot(rows, first, acknowledgedAtStart, issuedAtEnd) {
  assert.ok(Array.isArray(rows) && rows.length === width, 'Expected four counters');
  const updated = rows[0].value === 1;
  assert.ok(!acknowledgedAtStart || updated, 'Read missed a previously acknowledged write');
  assert.ok(issuedAtEnd || !updated, 'Read observed an unissued write');
  for (let i = 0; i < width; i++) {
    const row = rows[i];
    assert.equal(row.id, first+i, 'Wrong key or order in read');
    assert.equal(row.value, updated ? i+1 : 0, 'Invalid counter or torn transaction');
  }
  return updated;
}

const readAll = async db => (await db.query('SELECT id,value FROM counters ORDER BY id')).rows;
const sessions = async db => (await db.query(`SELECT pid, application_name, usename, client_addr IS NULL AS local
  FROM pg_stat_activity WHERE backend_type='client backend' AND datname=current_database() AND pid<>pg_backend_pid() ORDER BY pid`)).rows;

async function verifyTransaction(db, method, workload) {
  await db.query('TRUNCATE counters');
  await db.query('INSERT INTO counters VALUES (1,0),(2,0),(3,0),(4,0)');
  // Enforce isolation inside the actual write transaction, not in the auditor's
  // session. Drop this probe before the timed workload: no instrumentation cost.
  await db.query(`ALTER TABLE counters ADD CONSTRAINT probe_isolation CHECK
    (current_setting('transaction_isolation')='serializable' AND current_setting('transaction_read_only')='off') NOT VALID`);
  const a = agent();
  const committed = [{id:1,value:1},{id:2,value:2},{id:3,value:3},{id:4,value:4}];
  const snapshot = updated => exchange(a, 'GET', '/counters/1', 200, {type:'application/json',
    check:text => checkSnapshot(JSON.parse(text), 1, updated, updated)});
  try {
    if (workload === mixed) await snapshot(false);
    await exchange(a, 'POST', `/${method}/1`, 204);
    assert.deepEqual(await readAll(db), committed, 'Wrong four-statement commit');
    await rollback(a, `/${method}/2`); // fourth key missing after three successful updates
    assert.deepEqual(await readAll(db), committed, 'Rejected request left partial changes');
    if (workload === mixed) await snapshot(true);
  } finally { a.destroy(); }
  await db.query('ALTER TABLE counters DROP CONSTRAINT probe_isolation');
}

// Force the available sessions to block at PostgreSQL, not just in an HTTP
// queue. Give the first class all its eligible slots, then fill the remainder.
async function pressure(db, pool, method, first) {
  const leases = pools[pool], n = (first === 'write' ? leases.writer : leases.reader) + leases.flex;
  const agents = Array.from({length:8}, agent), requests = [];
  function send(kind, start) {
    for (const a of agents.slice(start,start+4)) requests.push((kind === 'write'
      ? rollback(a, `/${method}/1000000`) : readProbe(a)).then(() => null, error => error));
  }
  async function locks(count) {
    const deadline = performance.now()+1500;
    for (;;) {
      await db.query('SELECT pg_stat_clear_snapshot()');
      const {rows} = await db.query(`SELECT a.application_name,a.usename,a.client_addr IS NULL AS local,l.mode
        FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE NOT l.granted AND l.locktype='relation'
        AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND l.relation='counters'::regclass`);
      if (rows.length >= count) return rows;
      assert.ok(performance.now() < deadline, `Expected ${count} simultaneous ${pool} lock waiters (${first} first); saw ${rows.length}`);
      await delay(5);
    }
  }
  await db.query('BEGIN');
  try {
    await db.query('LOCK TABLE counters IN ACCESS EXCLUSIVE MODE');
    send(first, 0);
    assert.equal((await locks(n)).length, n);
    send(first === 'write' ? 'read' : 'write', 4);
    return checkLocks(await locks(4), pool, first);
  } finally {
    await db.query('ROLLBACK');
    const results = await Promise.all(requests);
    for (const a of agents) a.destroy();
    const error = results.find(Boolean); if (error) throw error;
  }
}

async function traffic(method, clients, requests, prior) {
  assert.equal(requests % clients, 0); assert.equal(prior % clients, 0);
  assert.ok(width * (prior + requests) / clients <= stride - 1024, 'Leave an untouched range between clients');
  const agents = Array.from({length:clients}, agent), us = [], headers = [];
  const start = performance.now();
  try {
    await Promise.all(agents.map(async (a, lane) => {
      let id = 1 + lane * stride + width * prior / clients;
      for (let i = lane; i < requests; i += clients, id += width) {
        const t = performance.now();
        const res = await exchange(a, 'POST', `/${method}/${id}`, 204);
        us.push((performance.now() - t) * 1000);
        headers.push(res.headers['server-timing']);
      }
    }));
    const seconds = (performance.now() - start) / 1000;
    assert.equal(us.length, requests);
    const timing = nativeTiming(headers); // Validate every header, including warm-up.
    return {...summary(us, seconds), pool_wait_p95_us:timing.pool.p95_us};
  } finally { for (const a of agents) a.destroy(); }
}

async function mixedTraffic(method, clients, requests, prior) {
  // Neighbors alternate opposite verbs and read the same quartet the other
  // lane writes. Neither client waits for its neighbor; there is no barrier.
  assert.equal(clients % 2, 0);
  assert.equal(requests % (2*clients), 0); assert.equal(prior % (2*clients), 0);
  const firstGroup = prior / (2*clients), endGroup = firstGroup + requests / (2*clients);
  assert.ok(width * endGroup <= stride - 1024, 'Leave an untouched range between clients');
  const issued = Array(clients).fill(firstGroup), acknowledged = issued.slice();
  const agents = Array.from({length:clients}, agent);
  const us = {read:[],write:[]}, headers = {read:[],write:[]}, read_snapshots = {before:0,after:0};
  const start = performance.now();
  try {
    await Promise.all(agents.map(async (a, lane) => {
      const peer = lane ^ 1;
      for (let g = firstGroup; g < endGroup; g++) {
        for (let turn = 0; turn < 2; turn++) {
          const write = turn === lane % 2, kind = write ? 'write' : 'read';
          const first = 1 + (write ? lane : peer) * stride + g * width;
          const t = performance.now();
          let res;
          if (write) {
            issued[lane] = g+1;
            res = await exchange(a, 'POST', `/${method}/${first}`, 204);
            acknowledged[lane] = g+1;
          } else {
            const committed = acknowledged[peer] > g;
            res = await exchange(a, 'GET', `/counters/${first}`, 200, {type:'application/json', check:text => {
              const updated = checkSnapshot(JSON.parse(text), first, committed, issued[peer] > g);
              read_snapshots[updated ? 'after' : 'before']++;
            }});
          }
          us[kind].push((performance.now() - t) * 1000);
          headers[kind].push(res.headers['server-timing']);
        }
      }
    }));
    const seconds = (performance.now() - start) / 1000;
    const metrics = (samples, timings) => ({...summary(samples, seconds), pool_wait_p95_us:nativeTiming(timings).pool.p95_us});
    assert.equal(us.read.length, requests/2); assert.equal(us.write.length, requests/2);
    return {...metrics(us.read.concat(us.write), headers.read.concat(headers.write)), read_snapshots,
      operations:{read:metrics(us.read,headers.read), write:metrics(us.write,headers.write)}};
  } finally { for (const a of agents) a.destroy(); }
}

async function trial(db, opts, entry, pinned) {
  const {pool, method, workload} = entry, {reader, flex} = pools[pool];
  const args = ['--hum-native','8','--timing','--postgres','4','--readers',String(reader+flex)];
  if (flex) args.push('--burst',String(flex));
  const child = pinned ? spawn('taskset', ['-c','0','/app',...args], {stdio:['ignore',2,2]})
    : spawn('/app', args, {stdio:['ignore',2,2]});
  let launchError;
  child.once('error', e => { launchError = e; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({code,signal})));
  const a = agent(); let verified = false;
  try {
    const deadline = performance.now()+30000;
    for (;;) {
      if (launchError) throw launchError;
      assert.equal(child.exitCode ?? child.signalCode, null, 'Native listener exited before readiness');
      try { await readProbe(a); break; }
      catch (e) { if (e.code !== 'ECONNREFUSED' || performance.now() >= deadline) throw e; await delay(25); }
    }
    a.destroy(); // An idle keep-alive must not occupy one of the eight probe workers.
    const before = await sessions(db);
    const session_counts = checkSessions(before, pool);
    await verifyTransaction(db, method, workload);
    const write_first = await pressure(db, pool, method, 'write');
    const read_first = pool === 'elastic' ? await pressure(db, pool, method, 'read') : undefined;
    const {clients, warmup_requests:warm, measured_requests:requests} = opts;
    // Room on heap pages for HOT updates; untouched index ranges between lanes
    // avoid false SSI conflicts. Seed and ANALYZE anew for each case.
    await db.query('ALTER TABLE counters SET (fillfactor=50)');
    await db.query('TRUNCATE counters');
    await db.query('INSERT INTO counters SELECT id,0 FROM generate_series(1,$1::integer) id', [clients*stride]);
    await db.query('ANALYZE counters');
    const load = workload === mixed ? mixedTraffic : traffic;
    const warmup = await load(method, clients, warm, 0);
    const warmWrites = warmup.operations?.write.requests ?? warmup.requests;
    checkFixture(await readAll(db), clients, stride, warmWrites);
    const measured = await load(method, clients, requests, warm);
    const operations = measured.operations ?? {write:measured};
    const measured_writes = operations.write.requests, measured_reads = operations.read?.requests ?? 0;
    checkFixture(await readAll(db), clients, stride, warmWrites + measured_writes);
    assert.deepEqual(await sessions(db), before, 'Session budget, identities or transport changed');
    verified = true;
    return {...entry, native_args:args, mutations_per_write:width, ...opts, ...measured, operations,
      measured_writes, measured_reads, measured_mutations:measured_writes*width, session_counts, blocked:{write_first,read_first},
      verified_rows:clients*stride, rollback_verified:true, write_isolation:'serializable', database_transport:'unix'};
  } finally {
    a.destroy();
    const stopped = child.kill('SIGTERM');
    const {code,signal} = await closed;
    if (verified) assert.ok(stopped && (signal === 'SIGTERM' || code === 143), `Native listener exited unexpectedly: ${code ?? signal}`);
  }
}

async function main() {
  const [profile, host, engine, docker_version, image, postgres_image, expected] = process.argv.slice(2);
  const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const app_sha256 = sha('/app');
  assert.equal(app_sha256, expected, 'The mounted listener is not the checked local executable');
  const opts = profiles[profile], plan = schedule(profile), pinned = profile === 'run';
  const {Client} = await import('pg');
  const db = new Client({host:'/pg', database:'native', user:'bench', application_name:'batch-auditor', connectionTimeoutMillis:5000});
  await db.connect();
  try {
    const {rows:[database]} = await db.query(`SELECT current_setting('server_version') AS version,
      current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit,
      current_setting('full_page_writes') AS full_page_writes, current_setting('listen_addresses') AS listen_addresses`);
    for (const setting of ['fsync','synchronous_commit','full_page_writes']) assert.equal(database[setting], 'on');
    assert.equal(database.listen_addresses, '');
    print({type:'environment', benchmark:'native-batch', profile, utc:new Date().toISOString(), ...opts,
      mutations_per_write:width, trials:plan.length, workers:8, pool_sessions:pools, lane_stride:stride,
      platform:`${process.platform}/${process.arch}`, host, engine, docker_version, image, postgres_image, database,
      cpu:cpus()[0].model, kernel:release(), server_cpu:pinned ? 0 : null, client_cpu:pinned ? 1 : null, postgres_cpu:pinned ? 1 : null,
      server_client_memory_mib:1024, database_memory_mib:1024, node:process.version,
      app_sha256, driver_sha256:sha(new URL(import.meta.url)), http_client_sha256:sha(new URL('../service/client.mjs',import.meta.url))});
    let trials = 0, measured_requests = 0, measured_reads = 0, measured_writes = 0;
    for (const entry of plan) {
      console.error(`${entry.workload}, round ${entry.round}, position ${entry.position}: ${entry.pool} / ${entry.method}`);
      const result = await trial(db, opts.workloads[entry.workload], entry, pinned);
      print({type:'trial', profile, ...result});
      trials++; measured_requests += result.requests;
      measured_reads += result.measured_reads; measured_writes += result.measured_writes;
    }
    assert.equal(trials, opts.rounds * 12);
    assert.equal(measured_reads, opts.rounds * 6 * opts.workloads[mixed].measured_requests / 2);
    assert.equal(measured_writes, opts.rounds * 6 * opts.workloads[writeOnly].measured_requests + measured_reads);
    assert.equal(measured_requests, measured_reads + measured_writes);
    print({type:'pass', benchmark:'native-batch', profile, rounds:opts.rounds, trials, measured_requests, measured_reads, measured_writes,
      measured_mutations:width*measured_writes, rollback_checks:trials, state_checks:2*trials, budget_checks:2*trials});
  } finally { await db.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
