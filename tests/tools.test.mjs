import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const host = fileURLToPath(new URL('../host/', import.meta.url));
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'hum-tools-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'app/src'), {recursive: true});
  return root;
}

// Use the actual Worker pipe protocol, but no container, listener or database.
// A snapshot router rejects requests before LOAD; a SQL router must never get one.
const service = `const {createInterface} = require('node:readline');
const [hello, body, kind] = process.argv.slice(1);
let loaded = !hello.startsWith('http\\t2');
console.log(hello);
createInterface({input: process.stdin}).on('line', line => {
  if (!loaded) {
    if (line !== 'LOAD\\t') process.exit(1);
    loaded = true; console.log('{"items":[]}'); return;
  }
  if (!line.startsWith('GET\\t/openapi.json\\t\\t\\t')) process.exit(2);
  if (kind === 'sql') { console.log('SQL\\t["get","SELECT 1",[]]'); return; }
  if (hello.startsWith('http\\t2')) process.stdout.write('\\t');
  console.log(JSON.stringify({status: kind === 'missing' ? 404 : 200, kind: 'json', body, title: '', allow: '', location: ''}));
});`;
async function document(hello, body, kind = '') {
  const { extractOpenApi } = await import('../host/openapi.mjs');
  return extractOpenApi(process.execPath, ['-e', service, hello, body, kind]);
}
const spec = '{"openapi":"3.1.0","info":{"title":"Board","version":"1"},"paths":{"/items":{"get":{"responses":{"200":{"description":"OK"}}}}},"x-maximum":9007199254740993}';

test('stored and migration-bearing job routers export the actual JSON without rounding schema values', async () => {
  for (const greeting of ['http\t2\ttrace\troles', 'http\t5\troles\t[{"id":"v1","sql":"not run"}]']) {
    assert.equal(await document(greeting, spec), spec);
  }
});

test('missing docs, a SQL request and a JSON response that is not a spec fail explicitly', async () => {
  await assert.rejects(document('http\t1', '{}', 'missing'), /openapi.*register|register.*openapi/i);
  await assert.rejects(document('http\t3\t[]', '', 'sql'), /SQL|database/i);
  await assert.rejects(document('http\t1', '{"openapi":"3.1.0","paths":[]}'), /OpenAPI document/i);
});

test('route discovery reads checked operation metadata and never prints schema or path-item metadata', t => {
  const root = project(t);
  mkdirSync(join(root, 'host'));
  const cli = join(root, 'host/openapi.mjs');
  copyFileSync(join(host, 'openapi.mjs'), cli);
  symlinkSync(join(host, 'worker.mjs'), join(root, 'host/worker.mjs'));
  writeFileSync(join(root, 'hum'), `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'worker app') process.exit(2);
process.argv = ['node', 'http\\t3\\t[]', require('node:fs').readFileSync('spec.json', 'utf8')];
${service}`, {mode: 0o755});
  const paths = {'/items/{id}': {parameters: [], put: {operationId: 'edit', summary: 'Edit\nitem'}, get: {}},
    '/ok': {get: {summary: 'Health'}}, 'x-count': 2};
  const set = paths => writeFileSync(join(root, 'spec.json'), JSON.stringify({openapi: '3.1.0', info: {title: 'Demo', version: '1'}, paths}));
  const run = (...args) => spawnSync(process.execPath, [cli, 'app', '--routes', ...args], {cwd: root, encoding: 'utf8'});
  set(paths);
  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), [
    {method: 'PUT', path: '/items/{id}', operationId: 'edit', summary: 'Edit\nitem'},
    {method: 'GET', path: '/items/{id}'}, {method: 'GET', path: '/ok', summary: 'Health'}]);
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  const lines = plain.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /PUT\s+\/items\/\{id\}.*edit.*Edit.*item/);
  assert.match(lines[1], /^GET\s+\/items\/\{id\}$/);
  assert.match(lines[2], /GET\s+\/ok.*Health/);
  set({});
  assert.match(run().stdout, /no documented routes/i);
  assert.deepEqual(JSON.parse(run('--json').stdout), []);
  set({'/ok': {get: {}}, '/bad': {post: []}});
  const bad = run('--json');
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /invalid.*operation/i);
});

function diagnostics(cwd, input) {
  return spawnSync(process.execPath, [join(host, 'diagnostics.mjs'), 'app'], {cwd, input, encoding: 'utf8'});
}
test('compiler hints retain the original bytes and map a labeled borrow failure to the editable file', t => {
  const cwd = project(t);
  writeFileSync(join(cwd, 'app/src/main.rt'), 'fn f() {}\n');
  const log = 'INFO: compiling\r\n\u001b[31merror:\u001b[0m this is read while it is mutably borrowed\n --> /workspace/app/src/main.rt:8:68\n8 | fn f() {}\n  |  ^\n';
  const run = diagnostics(cwd, log);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/src\/main\.rt:8:68/);
  assert.match(run.stderr, /borrow/i);
});

test('Rattle move and linear errors retain source locations without copying code, notes or absolute paths into hints', t => {
  const run = diagnostics(project(t), `error: this value may have been moved
  --> /tmp/bazel/sandbox/execroot/_main/app/src/main.rt:17:52
17 | fn f() { let _ = "secret-marker"; }
note: the move is at /workspace/app/src/main.rt:17:42
error: a value that can't be dropped is lost here; pass it on, or give its type \`Drop\` by a derive or a bound
 --> lib/hum/src/model.rt:19:9
error: this \`match\` doesn't cover \`SecretVariant\`
 --> /private/secret-marker.rt:2:9
`);
  assert.equal(run.status, 0);
  assert.match(run.stderr, /app\/src\/main\.rt:17:52:.*borrow/i);
  assert.match(run.stderr, /app\/src\/main\.rt:17:42/);
  assert.match(run.stderr, /lib\/hum\/src\/model\.rt:19:9:.*consum/i);
  assert.match(run.stderr, /match arm/i);
  assert.doesNotMatch(run.stderr, /secret-marker|SecretVariant|\/tmp|\/private/i);
});

test('nested typed macro failures lead to the app call and retain the expansion location and original cause', t => {
  const log = "error: `Draft` doesn't implement `hum::Bind`\n" +
    '    --> /workspace/lib/hum/src/bind.rt:20:13\n' +
    '     |\n  20 |         source_marker\n     |         ^^^^^\n' +
    'note: in the macro call at lib/hum/src/bind.rt:62:21\n' +
    'note: in the macro call at /private/tmp/bazel/execroot/_main/app/src/custom_api.rt:28:7\n' +
    'note: you may mean `source_marker`\n\nfound 1 error';
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /^Hum hint: app\/src\/custom_api\.rt:28:7:.*ApiInput/);
  assert.match(run.stderr, /lib\/hum\/src\/bind\.rt:20:13/);
  assert.doesNotMatch(run.stderr, /source_marker|Draft|\/private/);
});

test('Rattle method, field and module errors give distinct fixes at the reported project locations', t => {
  const log = "error: `Router<Database>` has no method `borrow` in scope\n --> app/src/custom_api.rt:9:8\n" +
    'error: `Record` has no visible field `captions`\n --> ./app/src/model_tasks.rt:31:6\n' +
    'error: no file was read for this module; if a macro leads to it, see docs/MACROS.md\n --> /workspace/app/src/main.rt:8:5\n' +
    "error: can't read app/src/custom_api.rt: No such file or directory (os error 2)\n" +
    "error: can't read /private/secret.rt: No such file or directory (os error 2)\n";
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/src\/custom_api\.rt:9:8:.*method.*trait/i);
  assert.match(run.stderr, /app\/src\/model_tasks\.rt:31:6:.*field/i);
  assert.match(run.stderr, /app\/src\/main\.rt:8:5:.*mod.*\.rt/i);
  assert.match(run.stderr, /app\/src\/custom_api\.rt:.*restore/i);
  assert.doesNotMatch(run.stderr, /captions|secret/);
});

test('cross-crate constants point to the consuming build rule without printing the private type', t => {
  const log = "error: the codegen interfaces don't describe `private::Fault`, so one is out of date, or a constant needs it and the crate's rule lacks `const_eval = True`\n" +
    '  --> app/src/main.rt:14:1\n';
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/src\/main\.rt:14:1:.*const_eval = True.*consuming.*BUILD\.bazel/);
  assert.doesNotMatch(run.stderr, /private::Fault/);
});

test('a borrowed request value and a read-only handler get different remedies', t => {
  const log = 'error: a lifetime may not live long enough\n --> app/src/custom_api.rt:12:23\n' +
    "error: this place can't be borrowed as mutable\n --> app/src/custom_api.rt:19:6\n";
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/src\/custom_api\.rt:12:23:.*outlive/i);
  assert.match(run.stderr, /app\/src\/custom_api\.rt:19:6:.*read.*write/i);
});

test('successful logs and diagnostic-looking source text acquire no misleading hints', t => {
  const cwd = project(t);
  const log = 'INFO: build complete\r\n3 | // ERROR: no such package\n4 | println!("error: nothing named x is in scope");';
  const run = diagnostics(cwd, log);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, log);
  assert.equal(run.stderr, '');
});

test('a missing Bazel target points at the package declaration rather than suggesting a compiler fix', t => {
  const cwd = project(t);
  const log = "ERROR: Skipping '//app': no such target '//app:app': target 'app' not declared in package 'app'\n";
  const run = diagnostics(cwd, log);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/BUILD\.bazel/);
  assert.match(run.stderr, /rattle_binary/);
});

test('missing vendored Bazel packages point to offline status, not a hand-written BUILD file', t => {
  const log = "ERROR: /workspace/app/BUILD.bazel:3:14: no such package 'hum_packages/notices': BUILD file not found\n";
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /\.\/hum package status/);
  assert.match(run.stderr, /restore/);
});

test('compiler type mismatches point to the annotated type rather than a missing delimiter', t => {
  // Headers from the pinned Rattle compiler/typeck/src/message.rt renderer.
  const log = 'error: expected `String`, found `&str`\n --> /workspace/app/src/main.rt:12:9\n' +
    'error: this needs a type annotation\n --> app/src/main.rt:18:2\n' +
    'error: this call takes 2 arguments, but has 1\n --> app/src/main.rt:22:5\n';
  const run = diagnostics(project(t), log);
  assert.equal(run.stdout, log);
  assert.match(run.stderr, /app\/src\/main\.rt:12:9:.*type/i);
  assert.match(run.stderr, /app\/src\/main\.rt:18:2:.*annotate/i);
  assert.match(run.stderr, /app\/src\/main\.rt:22:5:.*function declaration/i);
  assert.doesNotMatch(run.stderr, /delimiter|String|&str/);
});

// Exercise the generated launcher, replacing only tools that would need a
// daemon, a particular host CPU or a real compiler checkout.
function diagnosticProject(t, native) {
  const tmp = project(t), cwd = join(tmp, 'repairs'), bin = join(tmp, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  const tool = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', {mode:0o755});
  const env = {PATH:`${bin}:/usr/bin:/bin`, HOME:tmp, HUM_BAZEL_CACHE:'private-cache-value'};
  const create = spawnSync('/bin/bash', [join(host, '../hum'), 'new', ...(native ? [] : ['--hosted']), '--triage', cwd], {env, encoding:'utf8'});
  assert.equal(create.status, 0, create.stderr);
  const run = (...args) => spawnSync('/bin/bash', ['./hum', ...args], {cwd, env, encoding:'utf8'});
  return {cwd, env, tool, run};
}

for (const native of [false, true]) {
  const kind = native ? 'native' : 'hosted';
  test(`${kind} doctor distinguishes the networked Docker build from the hosted preview worker`, t => {
    const {cwd, tool, run} = diagnosticProject(t, native);
    tool('docker', 'echo private-engine-endpoint >&2; exit 1');
    const result = run('doctor');
    const text = result.stdout + result.stderr;
    assert.notEqual(result.status, 0);
    assert.match(text, /Docker.*default/i);
    assert.match(text, /entire project.*read.only/i);
    assert.match(text, /build[^\n]*network/i);
    assert.match(text, /trusted[^\n]*writable[^\n]*cache/i);
    assert.match(text, /fresh[^\n]*without secrets/i);
    assert.match(text, /Docker Engine unavailable/i);
    if (!native) assert.match(text, /preview app worker[^\n]*no network/i);
    assert.ok(!text.includes(cwd));
    assert.doesNotMatch(text, /private-engine-endpoint|private-cache-value/);
    tool('docker', 'case "$1" in info) echo "28.1.0-private-suffix 8589934592";; image) exit 1;; *) exit 9;; esac');
    const ready = run('doctor');
    assert.equal(ready.status, 0, ready.stdout + ready.stderr);
    assert.match(ready.stdout, /first build downloads/i);
    assert.doesNotMatch(ready.stdout + ready.stderr, /private-suffix/);
  });

  test(`${kind} doctor --json returns one safe build diagnosis even when a prerequisite fails`, t => {
    const {cwd, env, tool, run} = diagnosticProject(t, native);
    function diagnose(status, mode, code, ...args) {
      const r = run('doctor', '--json', ...args);
      assert.equal(r.status, status, r.stderr);
      assert.equal(r.stderr, '');
      assert.doesNotMatch(r.stdout, /private-|repairs/);
      const d = JSON.parse(r.stdout);
      assert.equal(d.ok, status === 0);
      assert.equal(d.mode, mode);
      assert.equal(d.code, code);
      assert.equal(d.requiresApproval, false);
      assert.deepEqual(d.next, []);
      assert.match(d.platform, /^(darwin|linux)-(amd64|arm64)$/);
      assert.ok(d.message);
    }
    tool('docker', 'echo private-engine-endpoint >&2; exit 1');
    diagnose(1, 'docker', 'docker_unavailable');
    tool('docker', 'case "$1" in info) echo "28.1.0-private-suffix 8589934592";; image) exit 1;; *) exit 9;; esac');
    diagnose(0, 'docker', 'ready');
    tool('docker', 'case "$1" in info) echo "28.1.0 8589934592";; image) echo cached;; *) echo private-log; exit 1;; esac');
    diagnose(1, 'docker', 'docker_launch_failed');
    diagnose(2, 'none', 'usage', '--json');
    env.HUM_LOCAL_RATTLE = join(cwd, 'private-toolchain');
    diagnose(1, 'local', 'local_unavailable');
    env.HUM_BUILD_MODE = 'docker';
    diagnose(1, 'none', 'build_conflict');
    delete env.HUM_LOCAL_RATTLE;
    env.HUM_BUILD_MODE = 'private-unknown';
    diagnose(1, 'none', 'invalid_build_mode');
    delete env.HUM_BUILD_MODE;
    mkdirSync(join(env.HOME, '.local/share/hum/rattle-3237c1496'), {recursive:true});
    diagnose(1, 'sandbox', 'sandbox_incomplete');
  });

  test(`${kind} doctor checks inherited local Rattle without trying Docker or disclosing paths`, t => {
    const {cwd, env, tool, run} = diagnosticProject(t, native);
    const rattle = join(cwd, '..', 'private-toolchain');
    env.HUM_LOCAL_RATTLE = rattle;
    for (const dir of ['build/checked', 'build/notices']) mkdirSync(join(rattle, dir), {recursive:true});
    for (const path of ['MODULE.bazel', 'build/notices/README.md', '../NOTICE', '../LICENSE', 'build/rattle']) {
      writeFileSync(join(rattle, path), 'fixture', {mode:0o755});
    }
    tool('uname', 'printf "Linux x86_64\\n"');
    tool('timeout', 'exit 0');
    tool('docker', 'exit 1');
    tool('bazel', 'echo private-bazel-version; exit 0');
    const result = run('doctor');
    const text = result.stdout + result.stderr;
    assert.equal(result.status, 0, text);
    assert.match(text, /local Linux.*HUM_LOCAL_RATTLE/i);
    assert.match(text, /runs? as your (user|account)/i);
    assert.match(text, /unset HUM_LOCAL_RATTLE/i);
    if (!native) assert.match(text, /preview app worker[^\n]*not network.isolated/i);
    assert.ok(!text.includes(cwd) && !text.includes(rattle));
    assert.doesNotMatch(text, /Docker Engine unavailable|private-bazel-version|private-cache-value/);
    tool('bazel', 'echo private-bazel-error >&2; exit 2');
    const failed = run('doctor');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout + failed.stderr, /Bazel/i);
    assert.doesNotMatch(failed.stdout + failed.stderr, /private-bazel-error/);
    env.HUM_LOCAL_RATTLE = '';
    const empty = run('doctor');
    assert.equal(empty.status, 2);
    assert.match(empty.stdout + empty.stderr, /unset HUM_LOCAL_RATTLE/i);
    assert.doesNotMatch(empty.stdout + empty.stderr, /Docker Engine unavailable/i);
  });
}

test('preview reports its boundary before starting the build, on stderr only', t => {
  const {tool, run} = diagnosticProject(t, false);
  tool('docker', 'printf "builder reached\\n" >&2; exit 1');
  const result = run('preview', '--check');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Docker.*default[\s\S]*preview app worker[^\n]*no network[\s\S]*builder reached/i);
});

test('doctor reports a missing locked package and altered vendor input even without Docker', t => {
  const cwd = project(t);
  const run = (script, args) => spawnSync(process.execPath, [join(host, script), ...args],
    {cwd, encoding:'utf8', env:{...process.env, PATH:cwd}});
  for (const name of ['hum_records', 'hum_csv']) {
    const r = run('package.mjs', ['install', name, name === 'hum_csv' ? '0.1.0' : '0.1.0-alpha.11']);
    assert.equal(r.status, 0, r.stderr);
  }
  rmSync(join(cwd, 'hum_packages/hum_csv'), {recursive:true});
  writeFileSync(join(cwd, 'hum_packages/hum_records/BUILD.bazel'), 'changed');
  const r = run('doctor.mjs', ['unused']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL[^\n]*hum_csv[^\n]*package restore/);
  assert.match(r.stdout, /FAIL[^\n]*hum_records[^\n]*outside hum_packages/);
  writeFileSync(join(cwd, 'hum-packages.lock'), JSON.stringify({version:1, packages:[{
    name:'hum_records', source:{type:'catalog', version:'0.1.0-alpha.11'}, files:{'lib.rt':'0'.repeat(64), '/private-lock-path':'x'}
  }]}));
  const invalid = run('doctor.mjs', ['unused']);
  assert.match(invalid.stdout, /FAIL[^\n]*hum-packages\.lock/);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-lock-path/);
});

test('formatter refuses a linked package source instead of replacing a file outside the package', t => {
  const cwd = project(t);
  const outside = join(cwd, 'other.rt');
  writeFileSync(outside, 'fn other(){}');
  symlinkSync(outside, join(cwd, 'app/src/module.rt'));
  const run = spawnSync('bash', [join(host, 'format.sh'), 'app', 'write', 'false'], {cwd, encoding: 'utf8'});
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /link.*module\.rt|module\.rt.*link/i);
  assert.equal(readFileSync(outside, 'utf8'), 'fn other(){}');
});

test('Docker formatter refuses damaged or linked cached tools before editing', async t => {
  if (Object.hasOwn(process.env, 'HUM_LOCAL_RATTLE') || Object.hasOwn(process.env, 'HUM_SANDBOX_RATTLE')) {
    return t.skip('Only the Docker formatter uses the shared executable.');
  }
  const {createProject} = await import('../host/new.mjs');
  const root = project(t);
  const cwd = createProject(join(root, 'starter'));
  const cache = join(root, 'cache');
  mkdirSync(cache);
  const tool = join(cache, 'hum-format-3237c1496bb7566637d2bacf51c67d8c984d4e56');
  const main = join(cwd, 'app/src/main.rt');
  const source = 'fn f(n:u8)->u8{n}\n';
  writeFileSync(main, source);
  const env = {...process.env, HUM_BAZEL_CACHE:cache};
  function refused() {
    const run = spawnSync('./hum', ['fmt'], {cwd, env, encoding:'utf8'});
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /refusing.*formatter/i);
    assert.equal(readFileSync(main, 'utf8'), source);
  }
  writeFileSync(tool, 'damaged executable\n');
  refused();
  rmSync(tool);
  symlinkSync('missing', tool);
  refused();
});

// Exercise the upstream parser/formatter, not a JS/Rust pretty-printer. The
// disposable project has its own sources but shares the normal toolchain cache.
test('official formatter handles proof syntax and protected text, checks without mutation, and refuses partial writes', async t => {
  const {createProject} = await import('../host/new.mjs');
  const cwd = join(project(t), 'starter');
  createProject(cwd);
  const nested = join(cwd, 'app/src/other');
  mkdirSync(nested);
  writeFileSync(join(nested, 'BUILD.bazel'), '');
  writeFileSync(join(nested, 'unrelated.rt'), 'not part of the selected package');
  const main = join(cwd, 'app/src/main.rt'), module = join(cwd, 'app/src/example.rt');
  const source = '//! keep  { this }\nfn f( n : u8 )->u8\n    ensures { result ≡ n }\n{let _s=r#"a  } // b"#;n}\n';
  writeFileSync(main, source);
  const fmt = (...args) => spawnSync('./hum', ['fmt', ...args], {cwd, encoding: 'utf8'});
  let run = fmt('--check');
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout + run.stderr, /app\/src\/main\.rt/);
  assert.equal(readFileSync(main, 'utf8'), source);
  // With the Docker tool ready, even new sources must be checked without Bazel.
  if (!Object.hasOwn(process.env, 'HUM_LOCAL_RATTLE')) rmSync(join(cwd, 'host/bazel.sh'));
  writeFileSync(module, 'fn broken(\n');
  run = fmt();
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /syntax error/);
  assert.equal(readFileSync(main, 'utf8'), source);
  rmSync(module);
  run = fmt();
  assert.equal(run.status, 0, run.stderr);
  const result = readFileSync(main, 'utf8');
  assert.match(result, /fn f\(n: u8\) -> u8/);
  for (const text of ['//! keep  { this }', 'result ≡ n', 'r#"a  } // b"#']) assert.ok(result.includes(text), text);
  run = fmt('app', '--check');
  assert.equal(run.status, 0, run.stderr);
});
