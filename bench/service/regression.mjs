// Read only completed, matched trials from one service run. Never substitute a
// historical runner's timings for the checkout measured alongside the candidate.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

const BASELINE = readFileSync(new URL('./baseline', import.meta.url), 'utf8').trimEnd();
const REFERENCE = readFileSync(new URL('./reference', import.meta.url), 'utf8').trimEnd();
const diagnostics = new Map();
const THRESHOLD = 10; // percent in the worse direction, inclusive
const [profile, directory, ...flags] = process.argv.slice(2);
if (!['measure','smoke'].includes(profile) || !directory || flags.some(f => f !== '--enforce')) {
  console.error('Usage: node bench/service/regression.mjs {measure|smoke} RESULT_DIR [--enforce]');
  process.exit(2);
}
const report = {schema_version: 2, profile, baseline: BASELINE, reference: REFERENCE, service_controls: [], candidate: null, enforce: flags.includes('--enforce'),
  threshold_pct: THRESHOLD, status: 'invalid', metrics: [], codec_sha256: null, codec_controls: [], native_diagnostics: [], warnings: [], errors: []};
const check = (ok, message) => { if (!ok) throw new Error(message); };
const positive = x => Number.isFinite(x) && x > 0;
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
function read(file) {
  try { return readFileSync(join(directory, file)); }
  catch (err) { throw new Error(`Cannot read ${file} (${err.code}).`); }
}
function median(xs) {
  const sorted = [...xs].sort((a,b) => a-b), i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : sorted[i-1] / 2 + sorted[i] / 2;
}
function compare(workload, metric, baseline, candidate) {
  if (profile === 'smoke') return;
  const delta_pct = baseline.map((b,i) => (candidate[i] - b) / b * 100);
  check(delta_pct.every(Number.isFinite), `Unrepresentable change in ${workload} ${metric}.`);
  const direction = metric === 'requests_per_second' ? -1 : 1;
  const breaches = delta_pct.filter(p => direction * p >= THRESHOLD).length;
  const regression = breaches > baseline.length / 2;
  report.metrics.push({workload, metric, baseline, candidate, delta_pct, median_delta_pct: median(delta_pct), breaches, regression});
}
function indexRows(text) {
  const rows = new Map();
  for (const [i,line] of text.trimEnd().split('\n').entries()) {
    let r;
    try { r = JSON.parse(line); } catch { throw new Error(`Invalid JSON on service-bench.jsonl line ${i+1}.`); }
    check(r && ['environment','baseline','adapter','trial','authenticated','pool','native-sql','native-split','paired','timing','replay','control','baseline-bindings','bindings'].includes(r.type), `Unexpected record on line ${i+1}.`);
    const key = JSON.stringify([r.type, r.framework, r.scenario, r.round,
      r.type === 'baseline' ? null : r.revision, r.type === 'pool' ? r.writer_connections : null]);
    check(!rows.has(key), `Duplicate service-bench.jsonl record on line ${i+1}.`);
    rows.set(key, r);
  }
  return {
    take(type, framework, scenario, round, revision, writers) {
      const parts = [type,framework,scenario,round,revision,writers], key = JSON.stringify(parts);
      const row = rows.get(key);
      check(row, `Missing ${parts.filter(x => x != null).join(' ')} record.`);
      rows.delete(key); return row;
    },
    finish() { check(!rows.size, `${rows.size} unexpected service record(s).`); },
  };
}
const scenarios = ['postgres-crud','postgres-list','postgres-ssr'];
const operations = {'postgres-crud':['create','read-created','update','read-updated','delete','read-deleted'],
  'postgres-list':['list'], 'postgres-ssr':['render'], 'postgres-write':['update']};
const duration = r => r && Number.isFinite(r.p50_us) && r.p50_us >= 0 && Number.isFinite(r.p95_us) && Number.isFinite(r.p99_us) && r.p50_us <= r.p95_us && r.p95_us <= r.p99_us;
const latency = r => duration(r) && r.p50_us > 0;
const positionOf = (index, round, count) => (index + count - (round - 1) % count) % count + 1;
function service(text) {
  const data = indexRows(text);
  const base = data.take('baseline'), env = data.take('environment'), smoke = profile === 'smoke';
  check(/^[0-9a-f]{40}$/.test(BASELINE) && base.revision === BASELINE && digest(base.app_sha256), 'Missing or incorrect pinned baseline identity.');
  check(/^[0-9a-f]{40}$/.test(REFERENCE) && REFERENCE !== BASELINE && base.reference === REFERENCE &&
    digest(base.reference_sha256) && base.reference_sha256 !== base.app_sha256, 'Missing or incorrect replay identity.');
  const [rounds,clients,warm,units] = smoke ? [1,2,2,4] : [4,8,256,2048];
  check(env.profile === (smoke ? 'smoke' : 'run') && env.platform === 'linux/x64' && env.rounds === rounds &&
    env.clients === clients && env.warmup_units === warm && env.measured_units === units, `Incorrect environment or workload for ${profile}.`);
  check(['app','gin','axum'].every(k => digest(env.sha256?.[k])) && digest(env.client_sha256), 'Missing executable or client identity.');
  check(digest(base.inferred_sha256) && base.inferred_sha256 !== base.app_sha256,
    'Missing or identical baseline binding builds.');
  check(env.binding_revision === report.candidate && digest(env.sha256.inferred) && env.sha256.inferred !== env.sha256.app,
    'Missing, identical or mismatched candidate binding builds.');
  check(/^sha256:[0-9a-f]{64}$/.test(env.image) && env.postgres_image ===
    'postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325', 'Missing image identity or unpinned PostgreSQL distribution.');
  check(env.server_cpu === 0 && env.database_cpu === 1 && env.client_cpu === 1 &&
    [env.server_memory_mib,env.database_memory_mib,env.client_memory_mib].every(n => n === 1024), 'Incorrect CPU or memory budget.');
  check(env.writer_connections === 1 && env.reader_connections === 2 && env.hum_native_connections === 1 &&
    env.hum_native_transport === 'unix' && Array.isArray(env.hum_pool_writers) && env.hum_pool_writers.length === 2 &&
    env.hum_pool_writers[0] === 1 && env.hum_pool_writers[1] === 4, 'Incorrect comparison connection budgets.');
  check(env.hum_tcp_workers === 8, 'Incorrect native TCP worker count.');
  const connector = env.authenticated_connector;
  check(digest(connector?.sha256) && connector.cpu === env.server_cpu && connector.memory_mib === 1024 && connector.sslmode === 'verify-full',
    'Missing authenticated connector identity, TLS configuration or budget.');
  const split = env.hum_native_split;
  check(split?.workers === 8 && split.writer_connections === env.writer_connections && split.reader_connections === env.reader_connections &&
    split.database_transport === 'unix', 'Incorrect native split budget.');
  let databaseVersion;
  function trial(type, framework, scenario, round, position, revision, writers) {
    const r = data.take(type, framework, scenario, round, revision, writers);
    const context = `${type} ${framework} ${scenario} round ${round}${revision ? ' ' + revision : ''}`;
    const scenarioIndex = scenarios.indexOf(scenario);
    check(r.position === position && (type === 'pool' || r.scenario_position === positionOf(scenarioIndex, round, scenarios.length)), `Incorrect order for ${context}.`);
    check(r.clients === clients && r.warmup_units === warm && r.measured_units === units, `Unmatched load for ${context}.`);
    const db = r.database;
    check(db?.fsync === 'on' && db.synchronous_commit === 'on' && typeof db.version === 'string' && db.version.length &&
      (!databaseVersion || db.version === databaseVersion), `Unmatched database for ${context}.`);
    databaseVersion = db.version;
    const ops = operations[scenario];
    check(r.requests === units * ops.length && positive(r.seconds) && positive(r.requests_per_second) &&
      Math.abs(r.requests_per_second * r.seconds - r.requests) <= r.requests * 1e-9 && latency(r), `Invalid throughput, count or latency for ${context}.`);
    check(r.operations && Object.keys(r.operations).length === ops.length && ops.every(op =>
      r.operations[op]?.requests === units && latency(r.operations[op])), `Invalid operation evidence for ${context}.`);
    if (framework === 'hum' && scenario === 'postgres-crud') check(ops.every(op =>
      ['queue','worker'].every(stage => duration(r.operations[op].server_timing?.[stage]))), `Missing or invalid Server-Timing for ${context}.`);
    if (type === 'timing') for (const op of ops) {
      const t = r.operations[op].server_timing, stages = ['pool','sql','commit','app','outside'];
      check(t && Object.keys(t).length === stages.length && stages.every(stage => duration(t[stage]) &&
        ['p50_us','p95_us','p99_us'].every(q => Number.isSafeInteger(t[stage][q]))), `Missing or invalid native timing for ${context} ${op}.`);
      if (!smoke) {
        const key = `${framework}/${revision || 'candidate'}/${op}`;
        if (!diagnostics.has(key)) diagnostics.set(key, {framework, revision:revision || 'candidate', operation:op, samples:[]});
        diagnostics.get(key).samples.push({round, client_p95_us:r.operations[op].p95_us, server_timing:t});
      }
    }
    if (type === 'replay' || type === 'control') {
      const reference = revision === 'reference' || (type === 'control' && framework === 'hum-tcp');
      check(r.app_sha256 === (reference ? base.reference_sha256 : base.app_sha256), 'Wrong executable in ' + context);
    }
    if (type === 'baseline-bindings') check(r.app_sha256 === (revision === 'typed' ? base.app_sha256 : base.inferred_sha256), 'Wrong executable in ' + context);
    if (type === 'bindings') check(r.app_sha256 === (revision === 'typed' ? env.sha256.app : env.sha256.inferred), 'Wrong executable in ' + context);
    if (type !== 'timing' && framework.startsWith('hum-')) check(ops.every(op => r.operations[op].server_timing === undefined),
      `Unexpected instrumentation for ${context}.`);
    if (type === 'authenticated') {
      const a = r.authentication;
      check(a?.hba_method === 'scram-sha-256' && a.system_user === 'scram-sha-256:bench' && a.tls_version === 'TLSv1.3' &&
        a.verified_sessions === env.reader_connections + env.writer_connections, `Invalid database authentication evidence for ${context}.`);
    }
    if (ops.length === 1) check(['p50_us','p95_us','p99_us'].every(key => r[key] === r.operations[ops[0]][key]),
      `Contradictory latency for ${context}.`);
    if (framework === 'hum-native') check(r.connections === env.hum_native_connections && r.database_transport === env.hum_native_transport,
      `Unmatched single-session budget for ${context}.`);
    if (framework === 'hum-split') check(r.writer_connections === split.writer_connections && r.reader_connections === split.reader_connections &&
      r.database_transport === split.database_transport, `Unmatched native split budget for ${context}.`);
    if (framework === 'hum-tcp') check(r.locked_reader_role === 'hum-native-reader' && r.locked_writer_role === 'hum-native-writer',
      `Unmatched native TCP lock roles for ${context}.`);
    if (framework !== 'hum-native' && framework !== 'hum-split' && type !== 'pool') check(r.writer_connections === env.writer_connections &&
      r.reader_connections === env.reader_connections && r.database_transport === 'tcp', `Unmatched TCP database budget for ${context}.`);
    return r;
  }
  for (const scenario of scenarios) {
    for (const framework of ['hum','hum-native','hum-split','hum-tcp']) {
      const before = [], after = [];
      for (let round = 1; round <= Math.min(rounds, 3); round++) {
        before.push(trial('paired', framework, scenario, round, round % 2 ? 1 : 2, 'baseline'));
        after.push(trial('paired', framework, scenario, round, round % 2 ? 2 : 1, 'candidate'));
      }
      for (const metric of ['requests_per_second','p95_us']) {
        compare(`${framework}/${scenario}`, metric, before.map(r => r[metric]), after.map(r => r[metric]));
      }
    }
    // These independent pairs never enter the release verdict.
    for (const framework of ['hum','hum-native','hum-tcp']) {
      const series = [['replay','reference','baseline'],['control','A','B']];
      if (framework === 'hum-tcp') series.push(['baseline-bindings','inferred','typed'], ['bindings','inferred','typed']);
      for (const [type,left,right] of series) {
        const pairs = [];
        for (let r = 1; r <= Math.min(rounds,3); r++) pairs.push([
          trial(type,framework,scenario,r,r % 2 ? 1 : 2,left), trial(type,framework,scenario,r,r % 2 ? 2 : 1,right),
        ]);
        if (smoke || scenario !== 'postgres-crud') continue;
        for (const metric of ['requests_per_second','p95_us','p99_us']) {
          const delta_pct = pairs.map(([a,b]) => 100 * (b[metric] / a[metric] - 1));
          check(delta_pct.every(Number.isFinite), 'Invalid control change.');
          report.service_controls.push({type,framework,metric,left,right,
            left_sha256:pairs[0][0].app_sha256,right_sha256:pairs[0][1].app_sha256,
            left_values:pairs.map(([a]) => a[metric]),right_values:pairs.map(([,b]) => b[metric]),
            delta_pct,median_delta_pct:median(delta_pct)});
        }
      }
    }
    for (let r = 1; r <= rounds; r++) {
      trial('native-sql', 'hum-native', scenario, r, 'after-pool');
      trial('native-split', 'hum-split', scenario, r, 'after-native');
      trial('timing', 'hum-split', scenario, r, 'diagnostic');
      for (const name of ['hum-native', 'hum-tcp']) {
        trial('timing', name, scenario, r, r % 2 ? 1 : 2, 'baseline');
        trial('timing', name, scenario, r, r % 2 ? 2 : 1, 'candidate');
      }
      for (const [i,framework] of ['hum','gin','axum','hum-tcp'].entries()) {
        trial('trial', framework, scenario, r, positionOf(i, r, 4));
        trial('authenticated', framework, scenario, r, positionOf(i, r, 4));
      }
    }
  }
  for (let r = 1; r <= rounds; r++) {
    trial('pool', 'hum', 'postgres-write', r, r % 2 ? 1 : 2, undefined, 1);
    trial('pool', 'hum', 'postgres-write', r, r % 2 ? 2 : 1, undefined, 4);
  }
  const samples = ['baseline','candidate'].map(revision => {
    const r = data.take('adapter', undefined, 'sqlite-list', undefined, revision);
    check(r.rows === 16 && r.bytes === 879 && r.queries_per_batch === 100 && Array.isArray(r.ns_per_query) &&
      r.ns_per_query.length === 10 && r.ns_per_query.every(n => Number.isSafeInteger(n) && n > 0), `Invalid SQLite adapter evidence for ${revision}.`);
    return r.ns_per_query;
  });
  compare('sqlite-list', 'ns_per_query', ...samples);
  data.finish();
}
function codec(text) {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/), labels = {prior:'baseline', '.':'candidate'};
  const hashes = {}, groups = {prior: [], '.': []}, controls = {prior:{A:[],B:[]}, '.':{A:[],B:[]}};
  let i = 0;
  for (const [label, revision] of Object.entries(labels)) {
    const line = lines[i++], hash = line?.slice(0, 64);
    check(digest(hash) && line.slice(64) === `  ${label}/.hum/bin/bench/service/codec/codec`, `Missing or incorrect ${revision} codec identity.`);
    hashes[revision] = hash;
  }
  function sample(label) {
    const line = lines[i++], prefix = label + ' ';
    const m = line?.startsWith(prefix) && /^16 rows, 879 bytes: (\d+) ns\/decode, (\d+) ns\/encode \(median\)$/.exec(line.slice(prefix.length));
    check(m && [+m[1],+m[2]].every(n => Number.isSafeInteger(n) && n > 0), `Invalid codec measurement or order on line ${i}; expected ${label}.`);
    return {ns_per_decode:+m[1], ns_per_encode:+m[2]};
  }
  for (const label of ['prior','.','.','prior','prior','.']) groups[label].push(sample(label));
  for (let round = 1; round <= 3; round++) for (const label of round % 2 ? ['prior','.'] : ['.','prior']) {
    for (const lane of round % 2 ? ['A','B'] : ['B','A']) controls[label][lane].push(sample(`control ${round} ${lane} ${label}`));
  }
  check(i === lines.length, 'Unexpected extra codec evidence.');
  report.codec_sha256 = hashes;
  for (const metric of ['ns_per_decode','ns_per_encode']) {
    compare('codec', metric, groups.prior.map(r => r[metric]), groups['.'].map(r => r[metric]));
    if (profile === 'smoke') continue;
    for (const [label, {A,B}] of Object.entries(controls)) {
      const a = A.map(r => r[metric]), b = B.map(r => r[metric]);
      const delta_pct = a.map((v,j) => (b[j] - v) / v * 100);
      report.codec_controls.push({revision:labels[label], metric, a, b, delta_pct, median_delta_pct:median(delta_pct)});
    }
  }
}
const pct = n => `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
function markdown() {
  const out = ['## Hum paired service benchmark', '', `Profile: **${profile}** · Result: **${report.status}** · Policy: ${report.enforce ? 'enforce' : 'warn'}`,
    '', `Baseline: \`${BASELINE}\` · Candidate: \`${report.candidate ?? 'unavailable'}\``, ''];
  if (report.errors.length) out.push(...report.errors.map(e => `- ${e}`), '', 'Do not use timings from this run.');
  else if (profile === 'smoke') out.push('Correctness only. No performance verdict or publishable timings.');
  else {
    out.push(`A warning requires at least ${THRESHOLD}% worse in a strict majority of matched pairs. Negative Δ is worse for requests/s; positive Δ is worse for time.`, '',
      '| Workload | Metric | Baseline median | Candidate median | Median paired Δ | Pairs at or beyond limit | Result |', '|---|---|---:|---:|---:|---:|---|');
    for (const m of report.metrics) out.push(`| ${m.workload} | ${m.metric} | ${median(m.baseline).toFixed(2)} | ${median(m.candidate).toFixed(2)} | ${pct(m.median_delta_pct)} | ${m.breaches}/${m.baseline.length} | ${m.regression ? '**regression**' : '—'} |`);
    out.push('', 'See `regression.json` for individual paired deltas; raw timings and runner details are in `service-benchmark`.');
    out.push('', '### PostgreSQL CRUD replay, same-build and binding controls', '',
      `Replay: baseline versus reference (\`${REFERENCE}\`). A/B: two independent launches of the reference on split TCP, or the baseline on hosted and single-session Unix. Compare typed versus inferred separately on the baseline (\`baseline-bindings\`) and candidate (\`bindings\`). All alternate order; none affects the verdict.`, '',
      '| Deployment | Series | Metric | Round 1 Δ | Round 2 Δ | Round 3 Δ | Median paired Δ |', '|---|---|---|---:|---:|---:|---:|');
    for (const c of report.service_controls) out.push(`| ${c.framework} | ${c.type} | ${c.metric} | ${c.delta_pct.map(pct).join(' | ')} | ${pct(c.median_delta_pct)} |`);
    out.push('', '### Codec same-binary controls', '', `Baseline SHA-256: \`${report.codec_sha256.baseline}\` · Candidate SHA-256: \`${report.codec_sha256.candidate}\``, '',
      'A and B are independent runs of the same executable. Order alternates by round. These deltas do not affect the verdict.', '',
      '| Binary | Metric | Round 1 Δ (B vs A) | Round 2 Δ | Round 3 Δ | Median paired Δ |', '|---|---|---:|---:|---:|---:|');
    for (const c of report.codec_controls) out.push(`| ${c.revision} | ${c.metric} | ${c.delta_pct.map(pct).join(' | ')} | ${pct(c.median_delta_pct)} |`);
    out.push('', '### Native PostgreSQL diagnostics', '', 'Separate instrumented runs, outside the verdict. Median of four p95s (µs). Do not add percentiles. Split Unix is candidate-only.', '',
      '| Deployment and revision | Operation | Client | Acquire | SQL | Commit | App | Outside dispatch |', '|---|---|---:|---:|---:|---:|---:|---:|');
    for (const {framework, revision, operation, samples} of report.native_diagnostics) {
      const phases = ['pool','sql','commit','app','outside'].map(stage => median(samples.map(s => s.server_timing[stage].p95_us)));
      out.push(`| ${framework} ${revision} | ${operation} | ${median(samples.map(s => s.client_p95_us)).toFixed(2)} | ${phases.join(' | ')} |`);
    }
  }
  return out.join('\n') + '\n';
}
mkdirSync(directory, {recursive:true});
try {
  // Only a successful producer writes this manifest, after its final server
  // check. Bind the revision and profile to exactly the trials being read.
  const manifest = read('completed.sha256').toString();
  let expected = '';
  const [runner, trials, timings] = ['runner.txt','service-bench.jsonl','codec.txt'].map(file => {
    const bytes = read(file);
    expected += `${createHash('sha256').update(bytes).digest('hex')}  ${file}\n`;
    return bytes.toString();
  });
  check(manifest === expected, 'Raw evidence does not match completed.sha256.');
  const revisions = [...runner.matchAll(/^Revision: ([a-f0-9]{40})\r?$/gm)], profiles = [...runner.matchAll(/^Profile: (.+?)\r?$/gm)];
  check(revisions.length === 1 && profiles.length === 1 && profiles[0][1] === profile, 'Missing revision or incorrect profile in runner.txt.');
  report.candidate = revisions[0][1];
  service(trials); codec(timings);
  report.native_diagnostics = [...diagnostics.values()];
  for (const m of report.metrics.filter(m => m.regression)) report.warnings.push(`${m.workload} ${m.metric}: ${pct(m.median_delta_pct)} median paired change; ${m.breaches}/${m.baseline.length} pairs regressed.`);
  report.status = profile === 'smoke' ? 'smoke' : report.warnings.length ? 'regression' : 'ok';
} catch (err) {
  report.metrics = []; // Partial timings must not look publishable.
  report.native_diagnostics = []; report.service_controls = []; report.codec_controls = []; report.codec_sha256 = null;
  report.errors.push(err.message);
}
writeFileSync(join(directory, 'regression.json'), JSON.stringify(report, null, 2) + '\n');
writeFileSync(join(directory, 'regression.md'), markdown());
for (const warning of report.warnings) console.log(`::warning::${warning.replaceAll('%','%25')}`);
for (const error of report.errors) console.error(`::error::${error.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A')}`);
process.exitCode = report.errors.length ? 2 : report.enforce && report.warnings.length ? 1 : 0;
