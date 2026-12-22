// Invoked only inside postgres.sh's private loopback namespace. The controller
// owns Docker; neither the host, worker nor driver can access its socket.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, statSync, writeFileSync} from 'node:fs';
import {connect} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from 'pg';

const [secondsArg, clientsArg, image, postgresImage] = process.argv.slice(2);
const seconds = Number(secondsArg), clients = Number(clientsArg);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400);
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 32);
const roles = {old:'drill', replacement:'drill_replacement'};
const database = role => `postgresql://${role}:disposable@127.0.0.1:5432/drill?sslmode=disable`;
const preDrainMs = 3000;
const root = mkdtempSync('/var/lib/hum/postgres-');
const markers = name => statSync(`${root}/${name}`, {throwIfNoEntry:false})?.size ?? 0;
// At least one independent writer per host, even in the single-client smoke case.
// Slots never change owner: the audit checks PostgreSQL's recorded login as well as every ID.
const lanes = Math.max(2, clients);
const owner = slot => slot % 2 ? 'replacement' : 'old'; // Slot 0 is reserved for the fault and drain.
const counts = Array(lanes + 1).fill(0);
const load = {type:'load', clients, seconds, elapsedMs:0, acknowledgedWrites:0, checkedReads:0};
const emit = obj => console.log(JSON.stringify(obj));
const total = () => counts.reduce((a,b) => a + b, 0);
const hosts = [];
function launch(id, port) {
  const env = {HUM_DATABASE:database(roles[id]), HUM_INSTANCE_ID:id, HUM_METRICS:'1', HUM_READERS:'1',
    HUM_PRE_DRAIN_MS:String(id === 'old' ? preDrainMs : 0)};
  const child = spawn(process.execPath, ['/opt/hum/host/server.mjs', '--port', String(port), '--', '/drill-app', '--postgres'], {
    cwd:root, env, stdio:['ignore','ignore','inherit'],
  });
  const exited = new Promise((resolve, reject) => child.once('error', reject).once('exit', (code, signal) => resolve({code, signal})));
  const host = {id, port, child, exited}; hosts.push(host); return host;
}
async function until(label, check, ms = 10000) {
  const deadline = performance.now() + ms;
  do { if (await check()) return; await sleep(25); } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}
async function request(host, path, method = 'GET', timeout = 10000) {
  const res = await fetch(`http://127.0.0.1:${host.port}${path}`, {method, redirect:'error', signal:AbortSignal.timeout(timeout)});
  return {status:res.status, body:await res.text()};
}
async function ready(host) {
  await until(`host ${host.port} readiness`, async () => {
    assert.equal(host.child.exitCode, null, 'host exited before becoming ready');
    assert.equal(host.child.signalCode, null, 'host was killed before becoming ready');
    try { return (await request(host, '/readyz')).status === 200; }
    catch (err) { if (err.cause?.code !== 'ECONNREFUSED') throw err; return false; }
  }, 30000);
}
async function cleanExit(host) {
  assert.deepEqual(await Promise.race([host.exited, sleep(17000, 'timeout', {ref:false})]), {code:0, signal:null}, 'host failed to drain');
}
async function metrics(host) {
  const res = await request(host, '/_hum/metrics'); assert.equal(res.status, 200); return res.body;
}
function counter(text, name) {
  const m = text.match(new RegExp(`^${name} (\\d+)$`, 'm')); assert.ok(m, `missing ${name}`); return Number(m[1]);
}
async function write(host, slot) {
  const seq = counts[slot] + 1;
  const res = await request(host, `/receipt/${slot}/${seq}`, 'POST');
  assert.equal(res.status, 204, `write ${slot}:${seq}: ${res.status} ${res.body}`);
  counts[slot] = seq;
}
async function readReceipt(host, slot, seq, present) {
  const res = await request(host, `/receipt/${slot}/${seq}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), present ? [{slot, seq}] : [], `lookup ${slot}:${seq}`);
}
async function soak(old, next, stage, durationMs) {
  const start = performance.now(), deadline = start + durationMs;
  const before = counts.slice(), byHost = {old:0, replacement:0};
  let nextReport = start + 30000;
  await Promise.all(Array.from({length:lanes}, async (_, i) => {
    const slot = i + 1, host = owner(slot) === old.id ? old : next, peer = host === old ? next : old;
    do {
      await write(host, slot); load.acknowledgedWrites++;
      await readReceipt(peer, slot, counts[slot], true); load.checkedReads++;
      const now = performance.now();
      if (now >= nextReport) {
        nextReport = now + 30000;
        emit({type:'sample', stage, acknowledgedWrites:load.acknowledgedWrites, elapsedMs:load.elapsedMs + Math.round(now - start)});
      }
    } while (performance.now() < deadline);
  }));
  for (let slot = 1; slot <= lanes; slot++) {
    const writes = counts[slot] - before[slot];
    assert.ok(writes > 0, `${stage}: idle slot ${slot}`);
    byHost[owner(slot)] += writes;
  }
  const elapsedMs = Math.round(performance.now() - start);
  load.elapsedMs += elapsedMs;
  emit({type:'load-phase', stage, elapsedMs, byHost});
}
async function outage(old, next) {
  await Promise.all(hosts.map(async host => {
    const before = await metrics(host);
    assert.equal(counter(before, 'hum_recoveries_total'), 0);
    assert.equal(counter(before, 'hum_recovery_attempts_total'), 0);
  }));
  const pending = request(old, '/interrupt/0/0', 'POST'); pending.catch(() => {});
  await until('INSERT completed inside open transaction', () => markers('attempts') === 1);
  assert.equal(markers('dispatches'), 1);
  // This acknowledgement overlaps a *known open* transaction on the other host.
  await write(next, 1);
  emit({type:'crash-postgres'});
  const failed = await pending;
  assert.ok(failed.status >= 500 && failed.status < 600, `expected failed in-flight write, got ${failed.status}`);
  await Promise.all(hosts.map(async host => {
    assert.equal((await request(host, '/healthz')).status, 200);
    await until(`${host.id} unavailable`, async () => (await request(host, '/readyz')).status === 503);
    const slot = host === old ? 0 : 1;
    assert.equal((await request(host, `/receipt/${slot}/0`, 'POST')).status, 503);
    // Counters advance before each reconnect; a second attempt proves a failed first replacement.
    await until(`${host.id} retry during outage`, async () => counter(await metrics(host), 'hum_recovery_attempts_total') >= 2);
    assert.equal((await request(host, '/readyz')).status, 503);
    assert.equal(counter(await metrics(host), 'hum_recoveries_total'), 0);
  }));
  emit({type:'start-postgres'});
  const byHost = Object.fromEntries(await Promise.all(hosts.map(async host => {
    await ready(host);
    const after = await metrics(host);
    const recoveries = counter(after, 'hum_recoveries_total'), recoveryAttempts = counter(after, 'hum_recovery_attempts_total');
    assert.equal(recoveries, 1);
    assert.match(after, /^hum_dependency_up\{dependency="sql"\} 1$/m);
    assert.match(after, /^hum_dependency_up\{dependency="worker"\} 1$/m);
    await readReceipt(host, 0, 0, false);
    return [host.id, {recoveries, recoveryAttempts, outageWriteStatus:503, outageReadiness:503, liveness:200}];
  })));
  await Promise.all([write(old, 0), write(next, 1)]);
  await Promise.all([readReceipt(next, 0, counts[0], true), readReceipt(old, 1, counts[1], true)]);
  assert.equal(markers('dispatches'), 1);
  emit({type:'recovery', interruptedStatus:failed.status, ...byHost.old, byHost, interruptDispatches:markers('dispatches')});
}
function listenerClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({host:'127.0.0.1', port});
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', err => {
      // SIGTERM can reset a connection already in the accept queue. Only a
      // fresh refusal proves that the listener has stopped accepting traffic.
      if (err.code === 'ECONNRESET') return resolve(false);
      if (err.code === 'ECONNREFUSED') return resolve(true);
      reject(err);
    });
    socket.setTimeout(1000, () => socket.destroy(new Error('Listener probe timed out')));
  });
}
async function handoff(old, next, db) {
  const seq = counts[0] + 1;
  const pending = request(old, `/drain/0/${seq}`, 'POST', 25000);
  pending.catch(() => {});
  await until('old worker inserted the receipt', () => markers('draining') === 1);
  assert.ok(old.child.kill('SIGTERM'));
  await until('old readiness withdrawn', async () => (await request(old, '/readyz')).status === 503, preDrainMs);
  await write(next, 1);
  const preDrainReceipt = [1, counts[1]];
  assert.equal((await request(old, '/healthz')).status, 200, 'replacement write must finish during grace');
  await until('old listener stopped accepting new connections', () => listenerClosed(old.port), preDrainMs + 4000);
  await write(next, 1);
  const replacementReceipt = [1, counts[1]];
  assert.equal((await db.query('SELECT FROM receipts WHERE slot=0 AND seq=$1', [seq])).rowCount, 0);
  assert.equal((await db.query('SELECT FROM receipts WHERE slot=1 AND seq=$1 AND writer=$2', [counts[1], roles.replacement])).rowCount, 1);
  writeFileSync(`${root}/release`, 'x', {flag:'wx'});
  assert.equal((await pending).status, 204);
  counts[0] = seq;
  await cleanExit(old);
  await readReceipt(next, 0, seq, true);
  await write(next, 1); await readReceipt(next, 1, counts[1], true);
  assert.ok(next.child.kill('SIGTERM')); await cleanExit(next);
  emit({type:'drain', oldPort:old.port, replacementPort:next.port, drainedReceipt:[0,seq], preDrainMs, preDrainReceipt,
    replacementReceipt, postExitReceipt:[1,counts[1]], cleanExits:2});
}
async function audit(db, stage) {
  // With a unique integer (slot,seq), N rows with endpoints 1 and N are
  // exactly the N acknowledged IDs. No per-write client-side ledger required.
  const {rows} = await db.query('SELECT slot, writer, min(seq) AS lo, max(seq) AS hi, count(*) AS n FROM receipts GROUP BY slot,writer ORDER BY slot,writer');
  assert.deepEqual(rows, counts.flatMap((n,slot) => n ? [{slot, writer:roles[owner(slot)], lo:'1', hi:String(n), n:String(n)}] : []), stage);
  const byHost = {old:0, replacement:0};
  for (const {writer,n} of rows) byHost[writer === roles.old ? 'old' : 'replacement'] += Number(n);
  const verified = {verifiedReceipts:byHost.old + byHost.replacement, byHost};
  emit({type:'audit', stage, clients, slots:rows.length, ...verified});
  return verified;
}
try {
  emit({type:'environment', profile:'hosted PostgreSQL', image, postgresImage, node:process.version, seconds, clients, lanes, instances:2, writers:1, readers:1});
  const old = launch('old', 4317); await ready(old);
  const next = launch('replacement', 4318); await ready(next);
  await soak(old, next, 'before-crash', seconds * 500);
  await outage(old, next);
  const db = new Client({connectionString:database(roles.old), connectionTimeoutMillis:5000, statement_timeout:30000});
  try {
    await db.connect();
    const {rows:[settings]} = await db.query("SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit");
    assert.deepEqual(settings, {fsync:'on', synchronous_commit:'on'});
    await audit(db, 'after-database-restart');
    await soak(old, next, 'after-recovery', seconds * 500);
    assert.equal(load.checkedReads, load.acknowledgedWrites); emit(load);
    await handoff(old, next, db);
    const verified = await audit(db, 'after-both-hosts-exited');
    assert.equal(markers('dispatches'), 1); assert.equal(markers('attempts'), 1);
    emit({type:'pass', acknowledgedWrites:total(), ...verified, interruptDispatches:1,
      interruptedReceiptAbsent:true, cleanHostExits:2, ...settings});
  } finally { await db.end(); }
} finally {
  for (const {child} of hosts) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await Promise.all(hosts.map(host => host.exited));
}
