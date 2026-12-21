// Run only through run.sh: a fresh private volume, isolated PID/network namespaces
// and a release runtime under a hard memory cap. Never accept an external URL or DB.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const [secondsArg, clientsArg, image] = process.argv.slice(2);
const seconds = Number(secondsArg), clients = Number(clientsArg);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400);
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 32);
const root = mkdtempSync('/var/lib/hum/drill-'), store = join(root, 'store');
mkdirSync(store);
const database = join(store, 'app.sqlite'), marker = join(root, 'attempts');
const origin = 'http://127.0.0.1:4317';
const emit = obj => console.log(JSON.stringify(obj));
const host = spawn(process.execPath, ['/opt/hum/host/server.mjs', '--port', '4317', '--', '/drill-app'], {
  cwd:root, env:{HUM_DATABASE:database, HUM_METRICS:'1'}, stdio:['ignore','ignore','inherit'],
});
const exited = new Promise((resolve, reject) => host.once('exit', (code, signal) => resolve({code, signal})).once('error', reject));
function alive() { assert.ok(host.exitCode === null && host.signalCode === null, 'host exited'); }
async function until(label, check, ms = 10000) {
  const deadline = performance.now() + ms;
  do { alive(); if (await check()) return; await sleep(20); } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}
async function request(path, method = 'GET') {
  const res = await fetch(origin + path, {method, redirect:'error', signal:AbortSignal.timeout(10000)});
  return {status:res.status, body:await res.text()};
}
async function metrics() {
  const res = await request('/_hum/metrics');
  assert.equal(res.status, 200);
  return res.body;
}
function metric(text, name) {
  const match = text.match(new RegExp(`^${name} (\\d+)$`, 'm'));
  assert.ok(match, `missing ${name}`);
  return Number(match[1]);
}
const children = () => readFileSync(`/proc/${host.pid}/task/${host.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
const attempts = () => statSync(marker, {throwIfNoEntry:false})?.size ?? 0;
const counts = Array(clients + 1).fill(0);
async function checkCounter(slot) {
  const res = await request(`/count/${slot}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), [{hits:counts[slot]}], `counter ${slot}`);
}
async function increment(slot) {
  assert.equal((await request(`/count/${slot}`, 'POST')).status, 204);
  counts[slot]++;
}

function resources() {
  let rssKiB = 0, fds = 0;
  const pids = [host.pid, ...children()];
  assert.equal(pids.length, 3, 'expected host, app and SQL processes');
  for (const pid of pids) {
    rssKiB += Number(readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+) kB$/m)[1]);
    fds += readdirSync(`/proc/${pid}/fd`).length;
  }
  return {rssKiB, fds, processes:pids.length};
}
async function soak() {
  const initial = resources(), peak = {...initial};
  let samples = 1, calls = 0, nextSample = 0, nextReport = 30000, maxMs = 0;
  const limits = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, Infinity];
  const buckets = limits.map(() => 0);
  function observe(start) {
    const ms = performance.now() - start;
    buckets[limits.findIndex(n => ms <= n)]++; maxMs = Math.max(maxMs, ms); calls++;
  }
  function sample() {
    const value = resources(); samples++;
    peak.rssKiB = Math.max(peak.rssKiB, value.rssKiB); peak.fds = Math.max(peak.fds, value.fds);
    assert.ok(value.rssKiB <= 384 * 1024 && value.fds <= 256, `server resource budget exceeded: ${JSON.stringify(value)}`);
    return value;
  }
  const start = performance.now(), deadline = start + seconds * 1000;
  await Promise.all(Array.from({length:clients}, async (_, i) => {
    const slot = i + 1;
    do {
      const now = performance.now(), elapsed = now - start;
      if (elapsed >= nextSample) {
        nextSample = elapsed + 500;
        const current = sample();
        if (elapsed >= nextReport) { nextReport = elapsed + 30000; emit({type:'sample', elapsedMs:Math.round(elapsed), calls, ...current}); }
      }
      const write = performance.now(); await increment(slot); observe(write);
      const read = performance.now(); await checkCounter(slot); observe(read);
    } while (performance.now() < deadline);
  }));
  const elapsed = performance.now() - start, final = sample();
  assert.ok(elapsed >= seconds * 1000 && counts.slice(1).every(n => n > 0));
  let cumulative = 0;
  const p95 = limits[buckets.findIndex(n => (cumulative += n) >= calls * 0.95)];
  emit({type:'load', seconds, clients, elapsedMs:Math.round(elapsed), requests:calls, requestsPerSecond:Math.round(calls * 1000 / elapsed),
    p95UpperMs:Number.isFinite(p95) ? p95 : '>10000', maxMs:Math.ceil(maxMs), samples, initial, peak, final});
}

async function interrupt(target, number) {
  const before = await metrics(), completed = metric(before, 'hum_recoveries_total');
  assert.equal(completed, number - 1);
  assert.equal(attempts(), number - 1);
  // Select the particular child of this host, not another process by name.
  const argv = target === 'worker' ? '/drill-app' : '/opt/hum/host/sql-worker.mjs';
  const matches = children().filter(pid => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(argv));
  assert.equal(matches.length, 1);
  const pending = request('/interrupt/0', 'POST');
  // Observe both outcomes even if the driver fails before consuming the response.
  pending.catch(() => {});
  await until('uncommitted SQL mutation', () => attempts() === number);
  const start = performance.now();
  if (target === 'storage') renameSync(store, store + '-offline'); // Keep the journal with the original database.
  process.kill(matches[0], 'SIGKILL');
  const failed = await pending;
  assert.ok(failed.status >= 500 && failed.status < 600, `interrupted write acknowledged: ${failed.status}`);
  assert.equal((await request('/healthz')).status, 200);
  if (target === 'storage') {
    assert.equal((await request('/readyz')).status, 503);
    assert.equal((await request('/count/0', 'POST')).status, 503);
    const tries = metric(before, 'hum_recovery_attempts_total');
    await until('replacement refused without the database', async () => metric(await metrics(), 'hum_recovery_attempts_total') > tries);
    assert.equal((await request('/readyz')).status, 503);
    assert.equal(existsSync(store), false, 'missing storage must not be initialized');
    renameSync(store + '-offline', store);
  }
  await until('readiness after recovery', async () => (await request('/readyz')).status === 200);
  const after = await metrics();
  assert.equal(metric(after, 'hum_recoveries_total'), completed + 1);
  assert.match(after, /^hum_dependency_up\{dependency="sql"\} 1$/m);
  assert.match(after, /^hum_dependency_up\{dependency="worker"\} 1$/m);
  await checkCounter(0); // No interrupted or outage write committed or replayed.
  await increment(0); await checkCounter(0); // A *new* request can commit.
  assert.equal(attempts(), number, 'interrupted handler was dispatched again');
  emit({type:'recovery', target, interruptedStatus:failed.status, elapsedMs:Math.round(performance.now() - start),
    recoveries:completed + 1, recoveryAttempts:metric(after, 'hum_recovery_attempts_total'), committedCounter:counts[0]});
}

try {
  emit({type:'environment', image, node:process.version, profile:'hosted SQLite', seconds, clients, cpus:2, containerMiB:512, serverRssBudgetKiB:384 * 1024, serverFdBudget:256});
  await until('initial ready', async () => {
    try { return (await request('/readyz')).status === 200; }
    catch (err) { if (err.cause?.code !== 'ECONNREFUSED') throw err; return false; }
  }, 20000);
  await increment(0);
  await soak();
  await interrupt('worker', 1);
  await interrupt('storage', 2);
  host.kill('SIGTERM');
  const stop = await Promise.race([exited, sleep(10000, 'timeout', {ref:false})]);
  assert.deepEqual(stop, {code:0, signal:null}, 'host failed to drain');
  // Check the actual file outside the host after all its connections are closed.
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const stored = db.prepare('SELECT slot,hits FROM counters ORDER BY slot').all();
    assert.deepEqual(stored.map(row => [row.slot, row.hits]), counts.map((n, slot) => [slot, n]));
    assert.equal(attempts(), 2);
    emit({type:'pass', acknowledgedWrites:counts.reduce((a,b) => a + b), persistedRows:stored.length, databaseBytes:statSync(database).size, interruptedWrites:2, interruptDispatches:attempts()});
  } finally { db.close(); }
} finally {
  if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
  await exited;
}
