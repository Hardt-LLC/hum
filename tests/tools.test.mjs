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
  writeFileSync(module, 'fn broken(\n');
  assert.notEqual(fmt().status, 0);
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
