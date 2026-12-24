import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const allRows = Array.from({length: 17}, (_, i) => ({id: i + 1, body: `Shift ${i + 1}: <north> & "east's" café`}));
export const fixture = allRows.slice(0, 16);
const origin = 'http://127.0.0.1:4317';
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export function expectRows(text, expected) {
  assert.deepEqual(JSON.parse(text), expected);
}
export function expectPage(rows) {
  const items = rows.map(({id, body}) => `<li>${id}: ${escape(body)}</li>`).join('');
  const expected = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><link rel="icon" href="data:,"></head><body><div id="hum-root"><ul>${items}</ul></div></body></html>`;
  return text => assert.equal(text, expected);
}
function distribution(us) {
  us.sort((a, b) => a - b);
  const rank = p => us[Math.ceil(us.length * p / 100) - 1];
  return {p50_us: rank(50), p95_us: rank(95), p99_us: rank(99)};
}
export function summary(us, seconds) {
  return {requests: us.length, seconds, requests_per_second: us.length / seconds, ...distribution(us)};
}
const empty = text => assert.equal(text, '');
const page = expectPage(fixture);

// One outstanding request per agent. No fetch redirects, decompression or automatic retries.
export function exchange(agent, method, path, status, {draft, check = empty, type} = {}, untimed = false) {
  const payload = draft === undefined ? undefined : JSON.stringify(draft);
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, origin), {agent, method, signal: AbortSignal.timeout(10000),
      headers: payload === undefined ? {} : {'content-type': 'application/json', 'content-length': Buffer.byteLength(payload)}}, async res => {
      try {
        const chunks = []; let size = 0;
        for await (const chunk of res) {
          if ((size += chunk.length) > 65536) throw new Error('Oversized reply');
          chunks.push(chunk);
        }
        assert.equal(res.httpVersion, '1.1');
        assert.equal(res.statusCode, status, `${method} ${path}: expected ${status}, got ${res.statusCode}`);
        if (type) assert.equal(res.headers['content-type']?.split(';')[0], type);
        if (untimed) assert.equal(res.headers['server-timing'], undefined, 'Unexpected native Server-Timing in a comparison');
        check(Buffer.concat(chunks, size).toString('utf8'));
        resolve(res);
      } catch (err) { reject(err); }
    });
    req.once('error', reject); req.end(payload);
  });
}
const rows = expected => ({type: 'application/json', check: text => expectRows(text, expected)});
const ignoreErrorBody = {check() {}};
const agent = () => new http.Agent({keepAlive: true, maxSockets: 1});

export async function verifyRows(db) {
  assert.deepEqual((await db.query('SELECT id,body FROM notes ORDER BY id')).rows, allRows);
}

export async function prepare(db) {
  const a = agent();
  try {
    // Only connection refusal is retryable during startup. A bad HTTP response aborts the run.
    const deadline = performance.now() + 30000;
    for (;;) {
      try { await exchange(a, 'GET', '/notes', 200, rows([])); break; }
      catch (err) { if (err.code !== 'ECONNREFUSED' || performance.now() >= deadline) throw err; await delay(50); }
    }
    // Insert more than a page, in reverse order. An unbounded scan must fail.
    for (const {id, body} of allRows.toReversed()) await exchange(a, 'POST', `/notes/${id}`, 201, {draft: {body}});
    await exchange(a, 'DELETE', '/notes/01', 400, ignoreErrorBody);
    await exchange(a, 'GET', '/notes', 200, rows(fixture));
    const id = 99, path = `/notes/${id}`;
    async function stored(expected) {
      assert.deepEqual((await db.query('SELECT id,body FROM notes WHERE id=$1', [id])).rows, expected);
    }
    await exchange(a, 'POST', path, 422, {...ignoreErrorBody, draft: {body: '   '}});
    await stored([]);
    await exchange(a, 'POST', path, 201, {draft: {body: '  before  '}});
    await stored([{id, body: 'before'}]);
    await exchange(a, 'POST', path, 409, {...ignoreErrorBody, draft: {body: 'wrong'}});
    for (const draft of [{body: 'wrong', extra: true}, {BODY: 'wrong'}, ['wrong']]) {
      await exchange(a, 'PATCH', path, 422, {...ignoreErrorBody, draft});
    }
    await stored([{id, body: 'before'}]);
    await exchange(a, 'PATCH', path, 204, {draft: {body: 'after'}});
    await stored([{id, body: 'after'}]);
    await exchange(a, 'DELETE', path, 204);
    await exchange(a, 'DELETE', path, 404, ignoreErrorBody);
    await exchange(a, 'PATCH', path, 404, {...ignoreErrorBody, draft: {body: 'missing'}});
    await stored([]);
    await exchange(a, 'GET', '/board', 200, {type: 'text/html', check: page});
  } finally { a.destroy(); }
}

// Leave a full B-tree leaf and heap page between concurrent clients even
// for tiny trials. Distinct rows on one index page can still conflict at SSI.
const writerStride = 2048;
export function serverTiming(headers) {
  const queue = [], worker = [];
  for (const header of headers) {
    const m = /^queue;dur=(\d+(?:\.\d{1,3})?), worker;dur=(\d+(?:\.\d{1,3})?)$/.exec(header);
    assert.ok(m, 'Missing or invalid hosted Server-Timing');
    const q = Math.round(Number(m[1]) * 1000), w = Math.round(Number(m[2]) * 1000);
    assert.ok(Number.isSafeInteger(q) && Number.isSafeInteger(w), 'Invalid Server-Timing duration');
    queue.push(q); worker.push(w);
  }
  return {queue:distribution(queue), worker:distribution(worker)};
}
export function nativePhases(header) {
  const match = /^pool;dur=(\d+\.\d{3}), sql;dur=(\d+\.\d{3}), commit;dur=(\d+\.\d{3}), app;dur=(\d+\.\d{3})$/.exec(header);
  assert.ok(match, 'Invalid native Server-Timing');
  for (let i = 1; i <= 4; i++) {
    match[i] = Number(match[i].replace('.', ''));
    assert.ok(Number.isSafeInteger(match[i]), 'Invalid native timing duration');
  }
  return match;
}
export function nativeTiming(headers, elapsed) {
  assert.ok(headers.length, 'Missing native timing samples');
  const samples = {pool:[], sql:[], commit:[], app:[]};
  const stages = Object.values(samples);
  for (const header of headers) {
    const match = nativePhases(header);
    for (let i = 0; i < stages.length; i++) stages[i].push(match[i+1]);
  }
  if (elapsed) {
    assert.equal(elapsed.length, headers.length);
    // Match each response before distribution() sorts any of these arrays.
    // This includes listener wait, transport, and client-side validation.
    samples.outside = elapsed.map((us, i) => {
      const rest = Math.round(us) - samples.pool[i] - samples.sql[i] - samples.commit[i] - samples.app[i];
      assert.ok(Number.isSafeInteger(rest) && rest >= -2, 'Server time exceeds the request interval');
      return Math.max(0, rest); // Four phases rounded independently to microseconds.
    });
  }
  return Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, distribution(values)]));
}
export async function batch(scenario, units, clients, measure, offset = 0, captureTiming = false, untimed = false, observe) {
  const agents = Array.from({length: clients}, agent), byOperation = new Map();
  // Keep identical collection overhead across CRUD lanes. Extra diagnostic
  // runs also capture timing on list and HTML responses, never the pairs.
  const headers = measure && !observe && (scenario === 'postgres-crud' || captureTiming) && new Map();
  let stopped = false;
  const started = measure && performance.now();
  try {
    await Promise.all(agents.map(async (a, lane) => {
      async function issue(op, method, path, status, opts) {
        if (stopped) throw new Error('Trial aborted');
        const start = measure && performance.now();
        const response = await exchange(a, method, path, status, opts, untimed);
        if (!measure) return;
        const us = (performance.now() - start) * 1000;
        if (observe) observe(op, start, us, response.headers);
        if (!byOperation.has(op)) byOperation.set(op, []);
        byOperation.get(op).push(us);
        if (headers) {
          if (!headers.has(op)) headers.set(op, []);
          headers.get(op).push(response.headers['server-timing']);
        }
      }
      for (let i = lane; i < units; i += clients) {
        if (scenario === 'postgres-list') await issue('list', 'GET', '/notes', 200, rows(fixture));
        else if (scenario === 'postgres-ssr') await issue('render', 'GET', '/board', 200, {type: 'text/html', check: page});
        else if (scenario === 'postgres-write') {
          const id = 1000 + lane * writerStride + offset + Math.floor(i / clients);
          await issue('update', 'PATCH', `/notes/${id}`, 204, {draft: {body: `Saved ${id}`}});
        }
        else {
          const id = 1000 + i, path = `/notes/${id}`, before = `Shift ${id} <open>`, after = `Shift ${id} & done`;
          await issue('create', 'POST', path, 201, {draft: {body: before}});
          await issue('read-created', 'GET', path, 200, rows([{id, body: before}]));
          await issue('update', 'PATCH', path, 204, {draft: {body: after}});
          await issue('read-updated', 'GET', path, 200, rows([{id, body: after}]));
          await issue('delete', 'DELETE', path, 204);
          await issue('read-deleted', 'GET', path, 200, rows([]));
        }
      }
    }));
    if (!measure) return;
    const seconds = (performance.now() - started) / 1000;
    // Header parsing and percentile sorting are outside the measured batch.
    const operations = Object.fromEntries([...byOperation].map(([op, us]) => {
      const server_timing = captureTiming ? captureTiming(headers.get(op), us) : undefined;
      return [op, {requests: us.length, ...distribution(us), server_timing}];
    }));
    if (byOperation.size === 1) {
      const [one] = Object.values(operations);
      return {...one, seconds, requests_per_second: one.requests / seconds, operations};
    }
    return {...summary([...byOperation.values()].flat(), seconds), operations};
  } finally { stopped = true; for (const a of agents) a.destroy(); }
}

// The audit query excludes its own backend, not unexpected application names.
export function splitBudget(sessions, transport = 'unix') {
  let readers = 0, writers = 0;
  for (const {application_name, local} of sessions) {
    assert.equal(local, transport === 'unix', `Expected native ${transport} connection`);
    if (application_name === 'hum-native-reader') readers++;
    else if (application_name === 'hum-native-writer') writers++;
    else assert.fail(`Unexpected native split session: ${application_name}`);
  }
  assert.equal(readers, 2, 'Expected two native reader connections');
  assert.equal(writers, 1, 'Expected one native writer connection');
  return {writer_connections: writers, reader_connections: readers, database_transport: transport};
}

// Outside the clock, fill the lazy TCP pools and observe simultaneous work,
// rather than inferring a read/write split from the number of idle connections.
export async function tcpBudget(db, nativeTcp, audit) {
  const probes = Array.from({length: 5}, agent);
  await db.query('BEGIN');
  let pending;
  try {
    await db.query('LOCK TABLE notes IN ACCESS EXCLUSIVE MODE');
    pending = Promise.allSettled(probes.map((a, i) => i < 3
      ? exchange(a, 'GET', '/notes', 200, rows(fixture))
      : exchange(a, 'PATCH', `/notes/${900 + i}`, 404, {draft:{body:'missing'}, ...ignoreErrorBody})));
    const deadline = performance.now() + 1500;
    for (;;) {
      // Lazy pools can open new sessions while this lock transaction is polling.
      await db.query('SELECT pg_stat_clear_snapshot()');
      const {rows: locks} = await db.query(`SELECT a.pid, l.mode, a.application_name, a.client_addr IS NULL AS local FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid=l.pid WHERE locktype='relation' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND relation='notes'::regclass`);
      if (locks.length >= 3) {
        const readers = locks.filter(l => l.mode === 'AccessShareLock').length;
        const writers = locks.filter(l => l.mode === 'RowExclusiveLock').length;
        assert.deepEqual([locks.length, readers, writers], [3, 2, 1], 'Expected two concurrent reads and one write');
        assert.ok(locks.every(l => l.local === false), 'Waiting sessions must use TCP');
        if (audit) await audit(locks.map(l => l.pid));
        if (nativeTcp) {
          const role = mode => locks.find(l => l.mode === mode).application_name;
          for (const l of locks) assert.equal(l.application_name, l.mode === 'AccessShareLock' ? 'hum-native-reader' : 'hum-native-writer');
          return {...splitBudget(locks, 'tcp'), locked_reader_role:role('AccessShareLock'), locked_writer_role:role('RowExclusiveLock')};
        }
        return {reader_connections: readers, writer_connections: writers, database_transport: 'tcp'};
      }
      assert.ok(performance.now() < deadline, 'Database connection budget not reached');
      await delay(10);
    }
  } finally {
    await db.query('ROLLBACK');
    const results = pending && await pending;
    for (const a of probes) a.destroy();
    for (const result of results ?? []) if (result.status === 'rejected') throw result.reason;
  }
}

// The receipt is written by the connector before it acknowledges startup, not by the app.
// Tie the upstream SYSTEM_USER to exactly the backends observed by an independent socket client.
export function authenticationEvidence(sessions, receipts, rules) {
  assert.deepEqual(rules, [{type:'hostssl', database:['native'], user_name:['bench'], address:'127.0.0.1',
    netmask:'255.255.255.255', auth_method:'scram-sha-256', error:null}], 'Unexpected active benchmark HBA configuration');
  const byPid = new Map(receipts.map(r => [r.pid,r.system_user]));
  assert.equal(byPid.size, receipts.length, 'Ambiguous authentication receipts');
  // The connector uses a fresh append-only log for each server. A fourth
  // receipt means a reconnect, even if three sessions are currently open.
  assert.equal(receipts.length, 3, 'Expected exactly three authenticated logins without reconnects');
  assert.equal(sessions.length, 3, 'Expected all three verified sessions to remain open');
  assert.equal(new Set(sessions.map(s => s.pid)).size, sessions.length);
  for (const s of sessions) {
    assert.equal(s.usename, 'bench'); assert.equal(s.address, '127.0.0.1');
    assert.equal(s.ssl, true); assert.equal(s.version, 'TLSv1.3');
    assert.equal(byPid.get(s.pid), 'scram-sha-256:bench', 'Missing SCRAM login for application backend');
  }
  return {hba_method:rules[0].auth_method, system_user:byPid.get(sessions[0].pid),
    tls_version:sessions[0].version, verified_sessions:sessions.length};
}

async function trial() {
  const {Client} = await import('pg');
  const [framework, roundText, positionText, clientsText, warmText, unitsText, writerText, revision, pair, comparison, app_sha256] = process.argv.slice(2);
  const [round, clients, warm, units] = [roundText, clientsText, warmText, unitsText].map(Number);
  const native = framework === 'hum-native', split = framework === 'hum-split';
  const diagnostic = ['timing', 'timing-split', 'timing-single'].includes(positionText);
  const position = revision ? Number(pair) : diagnostic ? 'diagnostic' : split ? 'after-native' : native ? 'after-pool' : Number(positionText);
  const authenticated = process.env.HUM_BENCH_AUTHENTICATED === '1';
  const db = new Client(authenticated ? {host:'/var/run/postgresql', database:'native', user:'postgres'} : {connectionString: process.env.HUM_DATABASE});
  await db.connect();
  try {
    const {rows: [database]} = await db.query(`SELECT current_setting('server_version') AS version,
      current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit`);
    assert.equal(database.fsync, 'on');
    assert.equal(database.synchronous_commit, 'on');
    await prepare(db);
    const verify = () => verifyRows(db);
    await verify();
    if (writerText) {
      const writers = Number(writerText), scenario = 'postgres-write';
      const connections = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name='hum'");
      assert.equal(connections.rows[0].n, writers + 2);
      // Seed enough records for point lookups even in a smoke run. Each PATCH
      // owns one distinct key so that a missed update cannot be overwritten.
      assert.equal(warm % clients, 0);
      assert.equal(units % clients, 0);
      assert.ok((warm + units) / clients <= writerStride - 1024);
      const size = clients * writerStride;
      await db.query("INSERT INTO notes SELECT id, 'pending' FROM generate_series(1000, $1::integer) AS id", [999 + size]);
      await db.query('ANALYZE notes');
      const check = async end => {
        const result = await db.query('SELECT id,body FROM notes ORDER BY id');
        assert.deepEqual(result.rows.slice(0, allRows.length), allRows);
        assert.equal(result.rows.length, allRows.length + size);
        for (let i = 0; i < size; i++) {
          const id = 1000 + i;
          assert.deepEqual(result.rows[allRows.length + i], {id, body: i % writerStride < end / clients ? `Saved ${id}` : 'pending'});
        }
      };
      await batch(scenario, warm, clients, false); await check(warm);
      const m = await batch(scenario, units, clients, true, warm / clients); await check(warm + units);
      console.log(JSON.stringify({type: 'pool', framework, scenario, round, position, writer_connections: writers,
        database, clients, warmup_units: warm, measured_units: units, ...m}));
      return;
    }
    const sessions = async () => (await db.query(`SELECT application_name, client_addr IS NULL AS local
      FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()`)).rows;
    async function singleBudget() {
      const open = await sessions();
      assert.deepEqual(open, [{application_name: 'hum-native', local: true}]);
      return {connections: open.length, database_transport: 'unix'};
    }
    if (native) await singleBudget();
    if (split) splitBudget(await sessions());
    const nativeTcp = framework === 'hum-tcp';
    if (nativeTcp) splitBudget(await sessions(), 'tcp');
    const audit = authenticated && (async locked => {
      const {rows: open} = await db.query(`SELECT a.pid, a.usename, host(a.client_addr) AS address, s.ssl, s.version FROM pg_stat_activity a
        LEFT JOIN pg_stat_ssl s USING (pid) WHERE a.datname=current_database() AND a.backend_type='client backend' AND a.pid<>pg_backend_pid()`);
      if (locked) assert.deepEqual(new Set(open.map(s => s.pid)), new Set(locked), 'Lock holders must be the audited sessions');
      const {rows: rules} = await db.query(`SELECT type, database, user_name, address, netmask, auth_method, error FROM pg_hba_file_rules
        WHERE type IS DISTINCT FROM 'local' OR error IS NOT NULL`);
      return authenticationEvidence(open, readFileSync('/audit/receipts','utf8').trimEnd().split('\n').map(s => JSON.parse(s)), rules);
    });
    const tcp = native || split ? undefined : await tcpBudget(db, nativeTcp, audit);
    const scenarios = ['postgres-crud', 'postgres-list', 'postgres-ssr'];
    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[(round - 1 + i) % scenarios.length];
      const untimed = !diagnostic && (native || split || nativeTcp);
      await batch(scenario, warm, clients, false, 0, false, untimed); await verify();
      const capture = diagnostic ? nativeTiming : framework === 'hum' && scenario === 'postgres-crud' && serverTiming;
      const m = await batch(scenario, units, clients, true, 0, capture, untimed); await verify();
      const budget = native ? await singleBudget() : split ? splitBudget(await sessions()) : audit ? {...tcp, authentication:await audit()} : tcp;
      if (tcp) {
        const open = await sessions();
        if (nativeTcp) splitBudget(open, 'tcp');
        assert.ok(open.length > 0 && open.length <= tcp.reader_connections + tcp.writer_connections && open.every(s => !s.local),
          'Unexpected session count or transport in TCP comparison');
      }
      const type = diagnostic ? 'timing' : authenticated ? 'authenticated' : revision ? comparison || 'paired' : split ? 'native-split' : native ? 'native-sql' : 'trial';
      console.log(JSON.stringify({type, revision: revision || undefined, app_sha256:app_sha256 || undefined,
        framework, scenario, round, position, scenario_position: i + 1, ...budget,
        database, clients, warmup_units: warm, measured_units: units, ...m}));
    }
  } finally { await db.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await trial();
