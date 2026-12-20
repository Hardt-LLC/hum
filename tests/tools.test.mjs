import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
