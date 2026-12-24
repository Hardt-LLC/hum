import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const tool = fileURLToPath(new URL('./regression.mjs', import.meta.url));
const sha = readFileSync(new URL('./baseline', import.meta.url), 'utf8').trimEnd();
const digest = 'b'.repeat(64);
const reference = readFileSync(new URL('./reference', import.meta.url), 'utf8').trimEnd();
const operations = {'postgres-crud': ['create', 'read-created', 'update', 'read-updated', 'delete', 'read-deleted'],
  'postgres-list': ['list'], 'postgres-ssr': ['render'], 'postgres-write': ['update']};
const scenarios = ['postgres-crud', 'postgres-list', 'postgres-ssr'];
function evidence(profile = 'measure') {
  const smoke = profile === 'smoke', rounds = smoke ? 1 : 4;
  const load = {clients: smoke ? 2 : 8, warmup_units: smoke ? 2 : 256, measured_units: smoke ? 4 : 2048};
  const rows = [{type: 'baseline', revision: sha, app_sha256: digest, inferred_sha256:'e'.repeat(64), reference, reference_sha256:'d'.repeat(64)}, {type: 'environment', ...load,
    profile: smoke ? 'smoke' : 'run', rounds, platform: 'linux/x64', sha256: {app: 'a'.repeat(64), inferred: 'f'.repeat(64), gin: digest, axum: digest}, client_sha256: digest,
    image: `sha256:${digest}`, postgres_image:'postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325',
    server_cpu: 0, database_cpu: 1, client_cpu: 1, server_memory_mib: 1024, database_memory_mib: 1024, client_memory_mib: 1024,
    writer_connections: 1, reader_connections: 2, hum_native_connections: 1, hum_native_transport: 'unix', hum_pool_writers: [1,4],
    hum_tcp_workers: 8, binding_revision: 'a'.repeat(40),
    authenticated_connector: {sha256: digest, cpu: 0, memory_mib: 1024, sslmode: 'verify-full'},
    hum_native_split: {workers: 8, writer_connections: 1, reader_connections: 2, database_transport: 'unix'}}];
  for (const revision of ['baseline', 'candidate']) rows.push({type: 'adapter', revision, scenario: 'sqlite-list',
    rows: 16, bytes: 879, queries_per_batch: 100, ns_per_query: Array(10).fill(1000)});
  for (let round = 1; round <= rounds; round++) {
    function trial(type, framework, scenario, position, extra = {}) {
      const ops = operations[scenario], requests = ops.length * load.measured_units;
      const latency = {p50_us: 50, p95_us: 100, p99_us: 500};
      rows.push({type, framework, scenario, round, position, ...extra, ...load, requests, seconds: requests / 100,
        requests_per_second: 100, ...latency, operations: Object.fromEntries(ops.map(k => [k, {requests: load.measured_units, ...latency,
          ...(framework === 'hum' && scenario === 'postgres-crud' && {server_timing:{queue:{...latency,p50_us:0}, worker:{...latency}}}),
          ...(type === 'timing' && {server_timing:{pool:{...latency,p50_us:0},sql:{...latency},commit:{...latency},
            app:{...latency},outside:{...latency}}})}])),
        database: {version: '17.12', fsync: 'on', synchronous_commit: 'on'}});
    }
    for (let i = 0; i < 3; i++) {
      const scenario = scenarios[(round - 1 + i) % 3], pos = {scenario_position: i + 1};
      for (let j = 0; j < 4; j++) {
        const name = ['hum', 'gin', 'axum', 'hum-tcp'][(round - 1 + j) % 4];
        const budget = {...pos, writer_connections: 1, reader_connections: 2, database_transport: 'tcp',
          ...(name === 'hum-tcp' && {locked_reader_role:'hum-native-reader', locked_writer_role:'hum-native-writer'})};
        trial('trial', name, scenario, j + 1, budget);
        if (name === 'hum-tcp') {
          trial('timing', name, scenario, round % 2 ? 1 : 2, {...budget, revision:'baseline'});
          trial('timing', name, scenario, round % 2 ? 2 : 1, {...budget, revision:'candidate'});
        }
        trial('authenticated', name, scenario, j + 1, {...budget, authentication: {hba_method:'scram-sha-256',
          system_user:'scram-sha-256:bench', tls_version:'TLSv1.3', verified_sessions:3}});
      }
      const single = {...pos, database_transport:'unix', connections:1};
      trial('native-sql', 'hum-native', scenario, 'after-pool', single);
      trial('timing', 'hum-native', scenario, round % 2 ? 1 : 2, {...single, revision:'baseline'});
      trial('timing', 'hum-native', scenario, round % 2 ? 2 : 1, {...single, revision:'candidate'});
      trial('native-split', 'hum-split', scenario, 'after-native', {...pos, writer_connections: 1, reader_connections: 2, database_transport: 'unix'});
      trial('timing', 'hum-split', scenario, 'diagnostic', {...pos, writer_connections: 1, reader_connections: 2, database_transport: 'unix'});
      if (round <= 3) for (const framework of ['hum', 'hum-native', 'hum-split', 'hum-tcp']) {
        const budget = framework === 'hum-tcp' ? {reader_connections:2, writer_connections:1, database_transport:'tcp',
          locked_reader_role:'hum-native-reader', locked_writer_role:'hum-native-writer'} :
          framework === 'hum-native' ? single : {reader_connections:2, writer_connections:1, database_transport:framework === 'hum-split' ? 'unix' : 'tcp'};
        trial('paired', framework, scenario, round % 2 ? 1 : 2, {...pos, ...budget, revision: 'baseline'});
        trial('paired', framework, scenario, round % 2 ? 2 : 1, {...pos, ...budget, revision: 'candidate'});
        if (framework !== 'hum-split') {
          const referenceHash = rows[0].reference_sha256;
          const controlHash = framework === 'hum-tcp' ? referenceHash : digest;
          for (const [type, lanes] of [['replay',[['reference',referenceHash],['baseline',digest]]],['control',[['A',controlHash],['B',controlHash]]],
            ...(framework === 'hum-tcp' ? [
              ['baseline-bindings',[['inferred',rows[0].inferred_sha256],['typed',digest]]],
              ['bindings',[['inferred',rows[1].sha256.inferred],['typed',rows[1].sha256.app]]],
            ] : [])]) {
            lanes.forEach(([revision,app_sha256],j) => trial(type, framework, scenario, (round + j - 1) % 2 + 1,
              {...pos, ...budget, revision, app_sha256}));
          }
        }
      }
    }
    for (const w of [1,4]) trial('pool', 'hum', 'postgres-write', (round % 2 === 1) === (w === 1) ? 1 : 2, {writer_connections: w});
  }
  const sample = '16 rows, 879 bytes: 100 ns/decode, 100 ns/encode (median)';
  const codec = [`${digest}  prior/.hum/bin/bench/service/codec/codec`, `${'c'.repeat(64)}  ./.hum/bin/bench/service/codec/codec`,
    ...['prior', '.', '.', 'prior', 'prior', '.'].map(v => `${v} ${sample}`)];
  for (let round = 1; round <= 3; round++) for (const v of round % 2 ? ['prior','.'] : ['.','prior']) {
    for (const lane of round % 2 ? ['A','B'] : ['B','A']) codec.push(`control ${round} ${lane} ${v} ${sample}`);
  }
  return {rows, codec:codec.join('\n'), profile, runner: `Revision: ${'a'.repeat(40)}\nProfile: ${profile}\n`};
}
function run(t, e, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-perf-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const files = {'runner.txt': e.runner, 'service-bench.jsonl': e.rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n',
    'codec.txt': e.codec === undefined ? undefined : e.codec + '\n'};
  let manifest = '';
  for (const [file, text] of Object.entries(files)) {
    if (text === undefined) continue;
    writeFileSync(join(dir, file), text);
    manifest += `${createHash('sha256').update(text).digest('hex')}  ${file}\n`;
  }
  if (!e.interrupted) writeFileSync(join(dir, 'completed.sha256'), manifest);
  if (e.replace) writeFileSync(join(dir, e.replace), files[e.replace].replace('a'.repeat(40), 'c'.repeat(40)) + '\n');
  const proc = spawnSync(process.execPath, [tool, e.profile, dir, ...flags], {encoding: 'utf8'});
  assert.ok([0,1,2].includes(proc.status), proc.stderr);
  return {status: proc.status, log: proc.stdout + proc.stderr, json: JSON.parse(readFileSync(join(dir, 'regression.json'))),
    markdown: readFileSync(join(dir, 'regression.md'), 'utf8')};
}
function paired(e) { return e.rows.filter(r => r.type === 'paired' && r.framework === 'hum' && r.scenario === 'postgres-list'); }
function rate(row, value) { row.requests_per_second = value; row.seconds = row.requests / value; }

test('one slow round or batch is not a regression; measurements on the good side of the threshold pass', t => {
  const e = evidence();
  for (const r of paired(e).filter(r => r.revision === 'candidate')) {
    rate(r, r.round === 1 ? 5 : 90.001); r.operations.list.p95_us = r.p95_us = r.round === 1 ? 499 : 109.999;
  }
  e.rows.find(r => r.type === 'adapter' && r.revision === 'candidate').ns_per_query[0] = 10000;
  e.codec = e.codec.replace('. 16 rows, 879 bytes: 100 ns/decode', '. 16 rows, 879 bytes: 900 ns/decode');
  const {status, json} = run(t, e, '--enforce');
  assert.equal(status, 0); assert.equal(json.status, 'ok'); assert.deepEqual(json.warnings, []);
  assert.ok(json.metrics.some(m => m.workload === 'hum-tcp/postgres-list' && m.metric === 'p95_us'));
});

test('matches by round, not file order or ratios of independent medians; boundary regressions warn and enforce', t => {
  const e = evidence();
  for (const r of paired(e)) {
    rate(r, (r.revision === 'baseline' ? [1000,100,10] : [900,200,9])[r.round - 1]);
    r.operations.list.p95_us = r.p95_us = (r.revision === 'baseline' ? [300,100,50] : [330,60,55])[r.round - 1];
  }
  e.rows.reverse();
  for (const [flags, exit] of [[[], 0], [['--enforce'], 1]]) {
    const {status, json, markdown, log} = run(t, e, ...flags);
    assert.equal(status, exit); assert.equal(json.status, 'regression'); assert.equal(json.warnings.length, 2);
    const bad = json.metrics.filter(m => m.regression);
    assert.deepEqual(bad.map(m => [m.metric, m.median_delta_pct, m.breaches]), [['requests_per_second',-10,2], ['p95_us',10,2]]);
    assert.match(markdown, /postgres-list/); assert.match(log, /::warning::.*postgres-list/);
  }
});

test('split Unix p95 compares the candidate to its own matched baseline, not to the single or TCP series', t => {
  const e = evidence();
  for (const r of e.rows.filter(r => r.type === 'paired' && r.framework === 'hum-split' && r.scenario === 'postgres-list' && r.revision === 'candidate')) {
    r.operations.list.p95_us = r.p95_us = r.round === 2 ? 100 : 110;
  }
  const {status, json} = run(t, e, '--enforce');
  assert.equal(status, 1);
  assert.deepEqual(json.metrics.filter(m => m.regression).map(m => [m.workload, m.metric, m.breaches]), [['hum-split/postgres-list', 'p95_us', 2]]);
});

test('authenticated comparison is complete and matched but never contributes paired timings', t => {
  const e = evidence();
  for (const r of e.rows.filter(r => r.type === 'authenticated')) rate(r, 1);
  const result = run(t, e, '--enforce');
  assert.equal(result.status, 0, result.log);
  assert.equal(result.json.metrics.length, 27);
  for (const damage of [
    (e,r) => e.rows.splice(e.rows.indexOf(r), 1), (e,r) => e.rows.push(r),
    (_,r) => { r.position = 4; }, (_,r) => { r.clients++; }, (_,r) => { r.measured_units--; },
    (_,r) => { r.reader_connections--; }, (_,r) => { r.authentication.verified_sessions--; },
    (_,r) => { r.authentication.system_user = 'trust:bench'; }, (_,r) => { r.authentication.hba_method = 'trust'; },
    (_,r) => { r.authentication.tls_version = null; }, (_,r) => { delete r.authentication; },
    e => { e.rows[1].authenticated_connector.cpu = 1; }, e => { e.rows[1].authenticated_connector.sslmode = 'require'; },
    e => { delete e.rows[1].authenticated_connector.sha256; },
    e => { e.rows[1].postgres_image = 'postgres:17-alpine'; },
    e => { e.rows.splice(e.rows.indexOf(paired(e)[0]), 1); },
  ]) {
    const e = evidence('smoke'); damage(e, e.rows.find(r => r.type === 'authenticated'));
    assert.equal(run(t, e).status, 2, String(damage));
  }
});

test('replay and same-build controls require matched pins, order and budgets but never change the release verdict', t => {
  const e = evidence();
  for (const row of e.rows.filter(r => r.type === 'control' && r.revision === 'B')) rate(row, 20);
  const {status,json,markdown} = run(t,e,'--enforce');
  assert.equal(status,0);
  assert.equal(json.service_controls.find(r => r.type === 'control' && r.framework === 'hum-native' && r.metric === 'requests_per_second').median_delta_pct,-80);
  assert.match(markdown,/hum-native .*-80\.00%/);
  for (const damage of [
    (e,r) => e.rows.splice(e.rows.indexOf(r),1), (_,r) => { r.connections = 2; }, (_,r) => { r.position = 2; },
    (_,r) => { r.app_sha256 = 'a'.repeat(64); }, e => { e.rows[0].reference = sha; },
    e => { delete e.rows.find(r => r.type === 'timing').operations.create.server_timing.outside; },
    e => { e.rows.find(r => r.type === 'replay').app_sha256 = digest; },
    e => { e.rows.find(r => r.type === 'replay' && r.framework === 'hum').database.fsync = 'off'; },
    e => { e.rows.find(r => r.type === 'control' && r.framework === 'hum').writer_connections = 4; },
    e => { e.rows.find(r => r.type === 'replay' && r.framework === 'hum').database_transport = 'unix'; },
    e => { delete e.rows.find(r => r.type === 'paired' && r.framework === 'hum').reader_connections; },
  ]) {
    const x = evidence('smoke'); damage(x,x.rows.find(r => r.type === 'control' && r.framework === 'hum-native'));
    const result = run(t,x); assert.equal(result.status,2,String(damage)); assert.deepEqual(result.json.service_controls,[]);
  }
});

test('TCP binding controls isolate each runtime and never enter the verdict', t => {
  const e = evidence();
  for (const r of e.rows) {
    if (r.scenario !== 'postgres-crud' || r.revision !== 'typed') continue;
    if (r.type === 'bindings') rate(r, [10,20,30][r.round-1]);
    if (r.type === 'baseline-bindings') rate(r, [200,150,100][r.round-1]);
  }
  const result = run(t,e,'--enforce');
  assert.equal(result.status,0,result.log);
  assert.equal(result.json.metrics.length,27);
  const c = result.json.service_controls.find(r => r.type === 'bindings' && r.framework === 'hum-tcp' && r.metric === 'requests_per_second');
  assert.deepEqual(c.left_values,[100,100,100]); assert.deepEqual(c.right_values,[10,20,30]);
  assert.deepEqual(c.delta_pct,[-90,-80,-70]); assert.equal(c.median_delta_pct,-80);
  const prior = result.json.service_controls.find(r => r.type === 'baseline-bindings' && r.metric === 'requests_per_second');
  assert.deepEqual(prior.delta_pct,[100,50,0]); assert.equal(prior.median_delta_pct,50);
  for (const [type,lane,damage] of [
    ['baseline-bindings','inferred',(e,r) => { r.app_sha256 = e.rows[1].sha256.inferred; }],
    ['baseline-bindings','typed',(e,r) => { r.app_sha256 = e.rows[1].sha256.app; }],
    ['baseline-bindings','inferred',(e,r) => { e.rows[0].inferred_sha256 = r.app_sha256 = digest; }],
    ['baseline-bindings','typed',(e,r) => e.rows.splice(e.rows.indexOf(r),1)],
    ['control','A',(e,r) => { r.app_sha256 = e.rows[0].app_sha256; }],
    ['replay','baseline',(e,r) => { r.app_sha256 = e.rows[0].reference_sha256; }],
    ['bindings','typed',(e,r) => { r.app_sha256 = e.rows[1].sha256.inferred; }],
    ['bindings','inferred',(e,r) => { r.app_sha256 = e.rows[0].reference_sha256; }],
    ['bindings','inferred',(e,r) => { e.rows[1].sha256.inferred = r.app_sha256 = e.rows[1].sha256.app; }],
    ['bindings','typed',e => { e.rows[1].binding_revision = sha; }],
    ['bindings','inferred',(e,r) => e.rows.splice(e.rows.indexOf(r),1)],
    ['bindings','typed',(_,r) => { r.position = 1; }],
    ['bindings','typed',(_,r) => { r.database_transport = 'unix'; }],
    ['control','B',(_,r) => { r.reader_connections = 1; }],
    ['replay','reference',(_,r) => { delete r.locked_writer_role; }],
    ['replay','reference',e => {
      const base = e.rows[0];
      for (const r of e.rows.filter(r => r.app_sha256 === base.reference_sha256)) r.app_sha256 = base.app_sha256;
      base.reference_sha256 = base.app_sha256;
    }],
  ]) {
    const e = evidence('smoke');
    damage(e,e.rows.find(r => r.type === type && r.framework === 'hum-tcp' && r.revision === lane));
    const invalid = run(t,e); assert.equal(invalid.status,2,String(damage)); assert.deepEqual(invalid.json.service_controls,[]);
  }
});

test('single-session diagnostics require both versions in alternating order and cannot leak into untimed pairs', t => {
  const single = e => e.rows.find(r => r.type === 'timing' && r.framework === 'hum-native' && r.scenario === 'postgres-list');
  for (const damage of [
    (e,r) => e.rows.splice(e.rows.indexOf(r),1), (_,r) => { r.position = 2; }, (_,r) => { r.revision = 'candidate'; },
    (_,r) => { r.connections = 2; }, (_,r) => { r.database_transport = 'tcp'; },
    (_,r) => { delete r.operations.list.server_timing.commit; },
    (e,r) => { e.rows.find(q => q.type === 'paired' && q.framework === 'hum-native' && q.scenario === r.scenario).operations = r.operations; },
  ]) {
    const e = evidence('smoke'); damage(e, single(e));
    assert.equal(run(t,e).status, 2, String(damage));
  }
});

test('all diagnostic deployments need every phase and cannot change the regression verdict', t => {
  const complete = evidence();
  for (const row of complete.rows.filter(r => r.type === 'timing')) rate(row, 1);
  const result = run(t, complete, '--enforce');
  assert.equal(result.status, 0, result.log);
  assert.equal(result.json.metrics.length, 27);
  assert.match(result.markdown, /hum-tcp baseline.*update.*100/);
  assert.match(result.markdown, /hum-tcp candidate.*update.*100/);
  assert.match(result.markdown, /hum-native baseline.*list.*100/);
  assert.match(result.markdown, /hum-native candidate.*list.*100/);
  for (const damage of [
    (rows,r) => rows.splice(rows.indexOf(r),1), (_,r) => { delete r.operations.update.server_timing.pool; },
    (_,r) => { r.operations['read-updated'].server_timing.commit.p95_us = -1; },
    (_,r) => { r.operations.delete.server_timing.sql.p99_us = 0; },
    (_,r) => { r.operations.create.server_timing.rollback = r.operations.create.server_timing.commit; },
  ]) {
    for (const framework of ['hum-split', 'hum-tcp']) {
      const e = evidence('smoke');
      damage(e.rows, e.rows.find(r => r.type === 'timing' && r.framework === framework && r.scenario === 'postgres-crud'));
      assert.equal(run(t,e).status,2);
    }
  }
});

test('TCP timing pairs require complete stages, session budget, lock roles and alternation', t => {
  for (const [revision, damage] of [
    ['baseline', r => { delete r.operations.render.server_timing.app; }],
    ['candidate', r => { delete r.operations.render.server_timing.app; }],
    ['candidate', r => { r.operations.render.server_timing.app.p99_us = 0; }],
    ['candidate', r => { r.position = 1; }], ['baseline', r => { delete r.revision; }],
    ['candidate', r => { r.reader_connections = 1; }], ['baseline', r => { delete r.locked_reader_role; }],
  ]) {
    const e = evidence('smoke');
    damage(e.rows.find(r => r.type === 'timing' && r.framework === 'hum-tcp' && r.scenario === 'postgres-ssr' && r.revision === revision));
    assert.equal(run(t, e).status, 2, String(damage));
  }
});

test('every hosted CRUD operation requires nonnegative ordered worker and queue evidence in both pairs', t => {
  for (const damage of [
    r => { delete r.operations.create.server_timing; }, r => { r.operations.update.server_timing.worker.p95_us = -1; },
    r => { r.operations.delete.server_timing.queue.p99_us = 5; }, r => { r.operations['read-created'].server_timing.worker.p50_us = null; },
  ]) {
    for (const revision of ['baseline', 'candidate']) {
      const e = evidence('smoke'); damage(e.rows.find(r => r.type === 'paired' && r.framework === 'hum' && r.scenario === 'postgres-crud' && r.revision === revision));
      assert.equal(run(t,e).status,2);
    }
  }
});

test('codec order reverses for the middle pair; SQLite needs six of ten over threshold', t => {
  const e = evidence();
  const values = [100,120,100,50,120,120];
  e.codec = e.codec.split('\n').map(s => /^(prior|\.) /.test(s) ? s.replace('100 ns/encode', `${values.shift()} ns/encode`) : s).join('\n');
  const sqlite = e.rows.find(r => r.type === 'adapter' && r.revision === 'candidate').ns_per_query;
  sqlite.fill(1300, 0, 5);
  const first = run(t, e).json;
  assert.deepEqual(first.metrics.filter(m => m.regression).map(m => m.metric), ['ns_per_encode']);
  sqlite[5] = 1100;
  assert.deepEqual(run(t, e).json.metrics.filter(m => m.regression).map(m => m.metric).sort(), ['ns_per_encode','ns_per_query']);
});

test('independent codec controls compare B to A for each binary, without triggering enforcement', t => {
  const e = evidence();
  e.codec = e.codec.replace(/(control \d B prior .*?: )100 ns\/decode/g, '$1900 ns/decode');
  const {status, json, markdown, log} = run(t, e, '--enforce');
  assert.equal(status, 0, log);
  assert.equal(json.metrics.length, 27);
  assert.deepEqual(json.codec_sha256, {baseline:digest, candidate:'c'.repeat(64)});
  const control = json.codec_controls.find(c => c.revision === 'baseline' && c.metric === 'ns_per_decode');
  assert.deepEqual(control.a, [100,100,100]); assert.deepEqual(control.b, [900,900,900]);
  assert.deepEqual(control.delta_pct, [800,800,800]);
  assert.match(markdown, /same-binary controls/i);
  for (const damage of [s => s.replace(digest, 'invalid'), s => s.replace('./.hum/', 'prior/.hum/'),
    s => s.replace('control 3 A .', 'control 3 A prior'), s => s.replace('control 2 B prior', 'control 2 A prior'),
    s => s.replace(/control 1 B prior[^\n]*\n/, ''), s => s.replace(/(control 3 B \. .*?: )100/, '$10'),
    s => s + '\n' + s.split('\n').at(-1)]) {
    const damaged = evidence('smoke'); damaged.codec = damage(damaged.codec);
    const invalid = run(t, damaged);
    assert.equal(invalid.status, 2, String(damage));
    assert.deepEqual(invalid.json.codec_controls, []);
  }
});

test('complete smoke validates the actual one-round workload without issuing a performance verdict', t => {
  const e = evidence('smoke'); rate(paired(e)[1], 1);
  const {status, json, markdown} = run(t, e, '--enforce');
  assert.equal(status, 0); assert.equal(json.status, 'smoke'); assert.deepEqual(json.metrics, []); assert.match(markdown, /correctness only/i);
  e.rows.splice(e.rows.findIndex(r => r.type === 'native-sql'), 1);
  assert.equal(run(t, e).status, 2);
});

test('a split trial is mandatory and must match the shared budget, socket transport and rotated workloads', t => {
  for (const damage of [
    (e, row) => e.rows.splice(e.rows.indexOf(row), 1), (e, row) => e.rows.push(row),
    (_, row) => { row.framework = 'hum-native'; }, (_, row) => { row.reader_connections = 1; },
    (_, row) => { row.writer_connections = 2; }, (_, row) => { row.database_transport = 'tcp'; },
    (_, row) => { row.position = 'after-pool'; }, (_, row) => { row.scenario_position = 3; },
    (e) => { e.rows[1].hum_native_split.workers = 4; }, (e) => { delete e.rows[1].hum_native_split; },
    (e) => { e.rows[1].hum_native_split.reader_connections = 3; }, (e) => { e.rows[1].hum_native_split.database_transport = 'tcp'; },
    (e) => { e.rows[1].reader_connections = 1; }, (e) => { e.rows[1].server_cpu = 1; },
    (e) => { e.rows[1].database_memory_mib = 2048; },
    e => { e.rows.find(r => r.type === 'trial' && r.framework === 'gin').writer_connections = 4; },
    e => { delete e.rows.find(r => r.type === 'trial' && r.framework === 'hum').reader_connections; },
    e => { e.rows.find(r => r.type === 'paired' && r.framework === 'hum-split' && r.revision === 'baseline').database_transport = 'tcp'; },
    e => { delete e.rows.find(r => r.type === 'paired' && r.framework === 'hum-split' && r.revision === 'candidate').reader_connections; },
    e => { e.rows.find(r => r.framework === 'hum-tcp' && r.revision === 'baseline').database_transport = 'unix'; },
    e => { delete e.rows.find(r => r.framework === 'hum-tcp' && r.revision === 'candidate').locked_writer_role; },
    e => { e.rows.find(r => r.framework === 'hum-tcp' && r.revision === 'candidate').reader_connections = 1; },
    e => { delete e.rows.find(r => r.framework === 'hum-tcp').locked_reader_role; },
    e => { e.rows.find(r => r.framework === 'hum-tcp').locked_writer_role = 'hum-native-reader'; },
    e => { e.rows.find(r => r.framework === 'hum-tcp').position = 1; },
    e => { e.rows.splice(e.rows.findIndex(r => r.framework === 'hum-tcp'), 1); },
    e => { e.rows.find(r => r.type === 'trial' && r.framework === 'axum').database_transport = 'unix'; },
  ]) {
    const e = evidence('smoke'); damage(e, e.rows.find(r => r.type === 'native-split'));
    const {status, json} = run(t, e);
    assert.equal(status, 2, String(damage)); assert.equal(json.status, 'invalid');
    assert.deepEqual(json.metrics, []);
  }
});

test('invalid, truncated or incomparable evidence fails even without enforcement and leaves reports', t => {
  for (const [label, damage] of Object.entries({
    malformed: e => e.rows.push('{'), unknown: e => e.rows.push({type: 'extra'}),
    missingPair: e => e.rows.splice(e.rows.indexOf(paired(e)[0]),1), duplicate: e => e.rows.push(paired(e)[0]),
    wrongBaseline: e => { e.rows[0].revision = '0'.repeat(40); }, wrongMode: e => { e.rows[1].profile = 'smoke'; },
    wrongRunner: e => { e.runner = 'Revision: unknown\nProfile: measure'; },
    badP95: e => { paired(e)[0].p95_us = 0; }, shortBatch: e => { paired(e)[0].requests--; },
    wrongOrder: e => { paired(e)[0].position = 2; }, wrongRate: e => { paired(e)[0].seconds *= 2; },
    badAdapter: e => e.rows[2].ns_per_query.pop(), mismatchedRows: e => e.rows[2].bytes++,
    shortCodec: e => { e.codec = e.codec.split('\n').slice(0,4).join('\n'); }, reversedCodec: e => { e.codec = e.codec.replace('prior', '.'); },
    noCodec: e => { delete e.codec; },
    differentLatency: e => { paired(e)[0].operations.list.p95_us *= 2; },
  })) {
    const e = evidence(); damage(e);
    const {status, json, markdown} = run(t, e);
    assert.equal(status, 2, label); assert.equal(json.status, 'invalid', label); assert.ok(json.errors.length, label);
    assert.match(markdown, /invalid/i, label);
  }
});

test('a final row is not proof of completion and raw evidence cannot be mixed across runs', t => {
  for (const change of [{interrupted:true}, ...['runner.txt','codec.txt','service-bench.jsonl'].map(replace => ({replace}))]) {
    const {status, json} = run(t, {...evidence(), ...change}, '--enforce');
    assert.equal(status, 2);
    assert.equal(json.status, 'invalid');
    assert.match(json.errors[0], /completed\.sha256/);
    assert.deepEqual(json.metrics, []);
  }
});
