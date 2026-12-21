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
const database = 'postgresql://drill:disposable@127.0.0.1:5432/drill?sslmode=disable';
const root = mkdtempSync('/var/lib/hum/postgres-');
const markers = name => statSync(`${root}/${name}`, {throwIfNoEntry:false})?.size ?? 0;
const counts = Array(clients + 1).fill(0); // Acknowledged sequence on each independent client, never a response log.
const emit = obj => console.log(JSON.stringify(obj));
const total = () => counts.reduce((a,b) => a + b, 0);
const hosts = [];
function launch(port) {
  const child = spawn(process.execPath, ['/opt/hum/host/server.mjs', '--port', String(port), '--', '/drill-app', '--postgres'], {
    cwd:root, env:{HUM_DATABASE:database, HUM_METRICS:'1', HUM_READERS:'1'}, stdio:['ignore','ignore','inherit'],
  });
  const exited = new Promise((resolve, reject) => child.once('error', reject).once('exit', (code, signal) => resolve({code, signal})));
  const host = {port, child, exited}; hosts.push(host); return host;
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
async function soak(host) {
  const start = performance.now(), deadline = start + seconds * 1000;
  let nextReport = start + 30000;
  await Promise.all(Array.from({length:clients}, async (_, i) => {
    const slot = i + 1;
    do {
      await write(host, slot); await readReceipt(host, slot, counts[slot], true);
      const now = performance.now();
      if (now >= nextReport) { nextReport = now + 30000; emit({type:'sample', acknowledgedWrites:total(), elapsedMs:Math.round(now - start)}); }
    } while (performance.now() < deadline);
  }));
  assert.ok(counts.slice(1).every(n => n > 0));
  emit({type:'load', clients, seconds, elapsedMs:Math.round(performance.now() - start), acknowledgedWrites:total(), checkedReads:total()});
}
async function outage(host) {
  const before = await metrics(host);
  assert.equal(counter(before, 'hum_recoveries_total'), 0);
  const pending = request(host, '/interrupt/0/0', 'POST'); pending.catch(() => {});
  await until('INSERT completed inside open transaction', () => markers('attempts') === 1);
  assert.equal(markers('dispatches'), 1);
  emit({type:'crash-postgres'});
  const failed = await pending;
  assert.ok(failed.status >= 500 && failed.status < 600, `expected failed in-flight write, got ${failed.status}`);
  assert.equal((await request(host, '/healthz')).status, 200);
  assert.equal((await request(host, '/readyz')).status, 503);
  const refused = await request(host, '/receipt/0/0', 'POST');
  assert.equal(refused.status, 503);
  // The host increments attempts before reconnecting. The second attempt
  // proves that at least one replacement actually failed during the outage.
  await until('failed replacement retried during outage', async () => counter(await metrics(host), 'hum_recovery_attempts_total') >= counter(before, 'hum_recovery_attempts_total') + 2);
  assert.equal((await request(host, '/readyz')).status, 503);
  assert.equal(counter(await metrics(host), 'hum_recoveries_total'), 0);
  emit({type:'start-postgres'});
  await ready(host);
  const after = await metrics(host);
  assert.equal(counter(after, 'hum_recoveries_total'), 1);
  assert.match(after, /^hum_dependency_up\{dependency="sql"\} 1$/m);
  assert.match(after, /^hum_dependency_up\{dependency="worker"\} 1$/m);
  await readReceipt(host, 0, 0, false);
  await write(host, 0); await readReceipt(host, 0, 1, true);
  assert.equal(markers('dispatches'), 1);
  emit({type:'recovery', interruptedStatus:failed.status, outageWriteStatus:refused.status, liveness:200, outageReadiness:503,
    recoveries:1, recoveryAttempts:counter(after, 'hum_recovery_attempts_total'), interruptDispatches:markers('dispatches')});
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
  await until('old listener stopped accepting new connections', () => listenerClosed(old.port), 4000);
  await write(next, 1);
  assert.equal((await db.query('SELECT FROM receipts WHERE slot=0 AND seq=$1', [seq])).rowCount, 0);
  writeFileSync(`${root}/release`, 'x', {flag:'wx'});
  assert.equal((await pending).status, 204);
  counts[0] = seq;
  await cleanExit(old);
  await readReceipt(next, 0, seq, true);
  assert.ok(next.child.kill('SIGTERM')); await cleanExit(next);
  emit({type:'drain', oldPort:old.port, replacementPort:next.port, drainedReceipt:[0,seq], replacementReceipt:[1,counts[1]], cleanExits:2});
}
async function audit(db, stage) {
  // With a unique integer (slot,seq), N rows with endpoints 1 and N are
  // exactly the N acknowledged IDs. No per-write client-side ledger required.
  const {rows} = await db.query('SELECT slot, min(seq) AS lo, max(seq) AS hi, count(*) AS n FROM receipts GROUP BY slot ORDER BY slot');
  assert.deepEqual(rows, counts.flatMap((n,slot) => n ? [{slot, lo:'1', hi:String(n), n:String(n)}] : []), stage);
  emit({type:'audit', stage, verifiedReceipts:total(), clients, slots:rows.length});
}
try {
  emit({type:'environment', profile:'hosted PostgreSQL', image, postgresImage, node:process.version, seconds, clients, writers:1, readers:1});
  const old = launch(4317); await ready(old); await soak(old); await outage(old);
  const db = new Client({connectionString:database, connectionTimeoutMillis:5000, statement_timeout:30000});
  try {
    await db.connect();
    const {rows:[settings]} = await db.query("SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit");
    assert.deepEqual(settings, {fsync:'on', synchronous_commit:'on'});
    await audit(db, 'after-database-restart');
    const next = launch(4318); await ready(next); await handoff(old, next, db);
    await audit(db, 'after-both-hosts-exited');
    assert.equal(markers('dispatches'), 1); assert.equal(markers('attempts'), 1);
    emit({type:'pass', acknowledgedWrites:total(), verifiedReceipts:total(), interruptDispatches:1, interruptedReceiptAbsent:true, cleanHostExits:2, ...settings});
  } finally { await db.end(); }
} finally {
  for (const {child} of hosts) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await Promise.all(hosts.map(host => host.exited));
}
