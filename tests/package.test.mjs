import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../host/package.mjs', import.meta.url));
const pkg = 'hum_packages/notices';
const src = 'snapshots/notices';
const lock = 'hum-packages.lock';
const commit = '63227cda8dea90f99c4bf3866ff692f5847fc8be';
function fixture(t, copyCatalog = false) {
  const root = mkdtempSync(join(tmpdir(), 'hum-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (...names) => join(root, ...names);
  const entry = copyCatalog ? path('linked-host/package.mjs') : cli;
  if (copyCatalog) {
    mkdirSync(path('host'));
    symlinkSync('host', path('linked-host'));
    copyFileSync(cli, path('host/package.mjs'));
    cpSync(new URL('../lib/hum_records', import.meta.url), path('lib/hum_records'), { recursive: true });
  }
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', timeout: 90_000 });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const fail = (...args) => { const r = run(...args); assert.equal(r.status, 1, r.stderr); return r.stderr; };
  mkdirSync(path(src, 'src/text'), { recursive: true });
  writeFileSync(path(src, 'src/lib.rt'), 'mod text;\n');
  writeFileSync(path(src, 'src/text/notice.rt'), 'pub const BODY: &str = "Notice";\n');
  writeFileSync(path(src, 'BUILD.bazel'), 'fail("must never be consumed")\n');
  writeFileSync(path(src, 'setup.sh'), 'exit 1\n');
  const install = () => ok('install', 'notices', 'local', src);
  return { path, run, ok, fail, install };
}

const records = 'hum_records', old = '0.1.0-alpha.10', current = '0.1.0-alpha.11';
const recordsFile = 'hum_packages/hum_records/src/lib.rt';
const firstHash = 'f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db';
const secondHash = 'feb0a6b51166ce4adef36e06e2d0f344d07403b645736fc7a0427c069049c9d9';

test('catalog search filters names and descriptions without touching a project', t => {
  const { path, ok, fail } = fixture(t);
  assert.match(ok('search'), /hum_csv/);
  const match = ok('search', 'CURSOR');
  assert.match(match, /hum_pagination/);
  assert.match(match, /hum_keyset/);
  assert.doesNotMatch(match, /hum_records|hum_csv/);
  assert.doesNotMatch(ok('search', 'unknown-name'), /hum_/);
  const versions = ok('versions', records);
  assert.ok(versions.includes(old) && versions.includes(current));
  for (const name of ['../hum_records', 'unknown', 'constructor', '__proto__']) {
    fail('versions', name); fail('install', name, current);
  }
  for (const version of ['latest', '^0.1.0', '../src', 'constructor', '0.0.0']) fail('install', records, version);
  assert.equal(existsSync(path(lock)), false);
});

test('catalog pins install actual releases, update only explicitly, and restore offline', t => {
  const { path, ok, fail } = fixture(t);
  const hash = () => createHash('sha256').update(readFileSync(path(recordsFile))).digest('hex');
  ok('install', records, old);
  ok('install', 'hum_csv', '0.1.0'); ok('install', 'hum_pagination', '0.1.0');
  ok('install', 'hum_keyset', '0.1.0');
  ok('install', 'hum_selection', '0.1.0');
  const original = readFileSync(path(lock));
  assert.equal(hash(), firstHash);
  fail('install', records, current);
  fail('update', records, 'latest');
  assert.deepEqual(readFileSync(path(lock)), original);
  rmSync(path('hum_packages'), { recursive: true });
  ok('restore'); ok('verify');
  assert.equal(hash(), firstHash);
  assert.deepEqual(readFileSync(path('hum_packages/hum_keyset/src/lib.rt')), readFileSync(new URL('../lib/hum_keyset/src/lib.rt', import.meta.url)));
  assert.deepEqual(readFileSync(path('hum_packages/hum_selection/src/lib.rt')), readFileSync(new URL('../lib/hum_selection/src/lib.rt', import.meta.url)));
  ok('update', records, current);
  assert.ok(ok('list').includes(current));
  assert.equal(hash(), secondHash);
  const upgraded = JSON.parse(readFileSync(path(lock)));
  assert.deepEqual(upgraded.packages.filter(p => p.name !== records), JSON.parse(original).packages.filter(p => p.name !== records));
  rmSync(path('hum_packages'), { recursive: true });
  ok('restore'); ok('verify');
  assert.equal(hash(), secondHash);
});

test('offline status distinguishes missing pins from edited inputs and never repairs either', t => {
  const { path, run, ok, install } = fixture(t);
  install(); ok('install', records, old); ok('install', 'hum_csv', '0.1.0');
  const before = readFileSync(path(lock));
  rmSync(path(src), { recursive: true });
  assert.ok(JSON.parse(ok('status', '--json')).ok);
  rmSync(path(pkg), { recursive: true });
  writeFileSync(path(recordsFile), 'local edits');
  mkdirSync(path('hum_packages/stray'));
  const result = run('status', '--json');
  assert.equal(result.status, 1);
  const {ok: healthy, entries} = JSON.parse(result.stdout);
  assert.equal(healthy, false);
  assert.deepEqual(Object.fromEntries(entries.map(e => [e.name, e.state])),
    {notices:'missing', hum_records:'altered', hum_csv:'verified', stray:'untracked'});
  assert.match(entries.find(e => e.name === 'notices').advice, /package restore/);
  assert.match(entries.find(e => e.name === records).detail, /src\/lib\.rt/);
  assert.equal(existsSync(path(pkg)), false);
  assert.deepEqual(readFileSync(path(lock)), before);
  assert.equal(readFileSync(path(recordsFile), 'utf8'), 'local edits');
});

test('status refuses a linked vendor root and an invalid or unsettled lock', t => {
  const { path, run, install } = fixture(t);
  install(); renameSync(path('hum_packages'), path('elsewhere'));
  symlinkSync(path('elsewhere'), path('hum_packages'));
  const invalid = () => {
    const result = run('status', '--json');
    assert.equal(result.status, 1);
    const {ok, entries} = JSON.parse(result.stdout);
    assert.equal(ok, false);
    assert.equal(entries.length, 1);
    return entries[0];
  };
  assert.match(invalid().detail, /directory|link/i);
  rmSync(path('hum_packages')); renameSync(path('elsewhere'), path('hum_packages'));
  mkdirSync(path('.hum-package-write'));
  assert.match(invalid().advice, /writer/i);
  rmSync(path('.hum-package-write'), {recursive:true});
  writeFileSync(path(lock), '{');
  assert.match(invalid().advice, /lock/i);
});

test('offline updates install just the selected pin even in a partial checkout', t => {
  const { path, ok, install } = fixture(t);
  install();
  ok('install', records, old);
  const unrelated = JSON.parse(readFileSync(path(lock))).packages.find(p => p.name === 'notices');
  rmSync(path(pkg), { recursive: true });
  rmSync(path(src), { recursive: true });
  ok('update', records, current);
  assert.equal(createHash('sha256').update(readFileSync(path(recordsFile))).digest('hex'), secondHash);
  rmSync(path('hum_packages'), { recursive:true });
  ok('update', records, old);
  assert.equal(createHash('sha256').update(readFileSync(path(recordsFile))).digest('hex'), firstHash);
  assert.equal(existsSync(path(pkg)), false);
  assert.deepEqual(JSON.parse(readFileSync(path(lock))).packages.find(p => p.name === 'notices'), unrelated);
});

test('a read-only retired source directory never strands a partially committed update', t => {
  const { path, ok, fail } = fixture(t);
  ok('install', records, old);
  const original = readFileSync(path(lock)), dir = path('hum_packages/hum_records/src');
  chmodSync(dir, 0o500);
  try {
    if (process.getuid() !== 0) {
      fail('update', records, current);
      assert.deepEqual(readFileSync(path(lock)), original);
      ok('verify');
    }
  } finally { chmodSync(dir, 0o700); }
  ok('update', records, current);
  ok('verify');
});

test('catalog updates reject edited vendor inputs and cannot replace unrelated local pins', t => {
  const { path, ok, fail } = fixture(t);
  ok('install', records, old);
  const pinned = readFileSync(path(lock));
  writeFileSync(path(recordsFile), 'edited module');
  fail('update', records, current); fail('restore');
  assert.equal(readFileSync(path(recordsFile), 'utf8'), 'edited module');
  assert.deepEqual(readFileSync(path(lock)), pinned);
  rmSync(path('hum_packages'), { recursive: true }); rmSync(path(lock));
  ok('install', records, 'local', src);
  const local = readFileSync(path(lock));
  fail('update', records, current);
  assert.deepEqual(readFileSync(path(lock)), local);
  ok('verify');
});

test('catalog digests bind both the bundled snapshot and the version in the project lock', t => {
  const { path, ok, fail } = fixture(t, true);
  writeFileSync(path('lib/hum_records/src/lib.rt'), 'different bytes');
  fail('install', records, current);
  assert.equal(existsSync(path(lock)), false);
  ok('install', records, old);
  const pinned = readFileSync(path(lock));
  fail('update', records, current);
  assert.deepEqual(readFileSync(path(lock)), pinned);
  ok('verify');
  const data = JSON.parse(pinned);
  data.packages[0].source.version = current;
  writeFileSync(path(lock), JSON.stringify(data));
  fail('verify');
  rmSync(path('hum_packages'), { recursive: true });
  fail('restore');
  assert.equal(existsSync(path(recordsFile)), false);
});
test('nested source survives a clean restore; verified vendored packages need no source', t => {
  const { path, ok, install } = fixture(t);
  install();
  assert.match(ok('list'), /notices.*snapshots\/notices/);
  const build = readFileSync(path(pkg, 'BUILD.bazel'), 'utf8');
  assert.notEqual(build, readFileSync(path(src, 'BUILD.bazel'), 'utf8'));
  assert.deepEqual(readdirSync(path(pkg)).sort(), ['BUILD.bazel', 'src']);
  const firstLock = readFileSync(path(lock), 'utf8');
  rmSync(path('hum_packages'), { recursive: true });
  ok('restore');
  assert.equal(readFileSync(path(pkg, 'src/text/notice.rt'), 'utf8'), 'pub const BODY: &str = "Notice";\n');
  assert.equal(readFileSync(path(pkg, 'BUILD.bazel'), 'utf8'), build);
  assert.equal(readFileSync(path(lock), 'utf8'), firstLock);
  rmSync(path(src), { recursive: true });
  ok('verify');
  ok('restore');
});

test('verify, install and restore refuse altered or untracked build inputs', t => {
  const { path, ok, fail, install } = fixture(t);
  install();
  for (const name of ['BUILD.bazel', 'src/lib.rt', 'BUILD', 'src/extra.rt']) {
    const target = path(pkg, name);
    const before = existsSync(target) ? readFileSync(target) : null;
    writeFileSync(target, 'changed');
    fail('verify'); fail('restore'); fail('install', 'second', 'local', src);
    assert.equal(readFileSync(target, 'utf8'), 'changed');
    if (before) writeFileSync(target, before); else rmSync(target);
  }
  ok('verify');
  renameSync(path(lock), path('old-lock'));
  fail('verify');
  fail('install', 'second', 'local', src);
});

test('a competing writer never removes another staging area or replaces a pin', t => {
  const { path, ok, fail, install } = fixture(t);
  install();
  const pinned = readFileSync(path(lock), 'utf8');
  mkdirSync(path('.hum-package-write'));
  writeFileSync(path('.hum-package-write/active'), 'preserve');
  fail('install', 'second', 'local', src);
  fail('restore');
  assert.equal(readFileSync(path('.hum-package-write/active'), 'utf8'), 'preserve');
  assert.equal(existsSync(path('hum_packages/second')), false);
  // The lock has been published but a complete package is not in place.
  rmSync(path(pkg), { recursive: true });
  fail('verify');
  renameSync(path('.hum-package-write'), path('abandoned'));
  ok('restore');
  ok('verify');
  fail('install', 'notices', 'local', src);
  assert.equal(readFileSync(path(lock), 'utf8'), pinned);
});
test('drift in even the last of several missing sources publishes no unverified restore', t => {
  const { path, ok, fail, install } = fixture(t);
  install();
  mkdirSync(path('other/src'), { recursive: true });
  writeFileSync(path('other/src/lib.rt'), 'pub const ID: u32 = 1;');
  ok('install', 'other', 'local', 'other');
  rmSync(path('hum_packages'), { recursive: true });
  const locked = readFileSync(path(lock), 'utf8');
  writeFileSync(path('other/src/lib.rt'), 'pub const ID: u32 = 2;');
  fail('restore');
  assert.equal(existsSync(path(pkg)), false);
  assert.equal(existsSync(path('hum_packages/other')), false);
  assert.equal(readFileSync(path(lock), 'utf8'), locked);
});

test('rejects unsafe sources, links, lock paths and unpinned network origins', t => {
  const { path, fail, install } = fixture(t);
  fail('install', '../outside', 'local', src);
  for (const dir of ['../snapshots', '/tmp', 'snapshots/../snapshots/notices', 'snapshots\\notices']) fail('install', 'notices', 'local', dir);
  for (const [repo, ref, dir] of [['Hardt-LLC/hum', 'main', 'lib/hum_records'], ['example.com:8080/a/b', commit, src], ['Hardt-LLC/hum', commit, '%2e%2e/foo']]) {
    fail('install', 'notices', 'github', repo, ref, dir);
  }
  symlinkSync(path(src), path('linked'));
  fail('install', 'notices', 'local', 'linked');
  symlinkSync(path('snapshots'), path(src, 'src/linked'));
  fail('install', 'notices', 'local', src);
  rmSync(path(src, 'src/linked'));
  install();
  renameSync(path(pkg), path('moved'));
  symlinkSync(path('moved'), path(pkg));
  fail('verify'); fail('restore');
  rmSync(path('hum_packages'), { recursive: true });
  symlinkSync(path('snapshots'), path('hum_packages'));
  fail('restore');
  assert.equal(readFileSync(path(src, 'BUILD.bazel'), 'utf8'), 'fail("must never be consumed")\n');
  rmSync(path('hum_packages'));
  const data = JSON.parse(readFileSync(path(lock)));
  data.packages[0].files['../escaped.rt'] = '0'.repeat(64);
  writeFileSync(path(lock), JSON.stringify(data));
  fail('restore');
  assert.equal(existsSync(path('escaped.rt')), false);
});

test('installs the published records library and restores identical bytes from its pinned source', { skip: process.env.HUM_TEST_PACKAGE_GITHUB !== '1' }, t => {
  const { path, ok } = fixture(t);
  ok('install', 'hum_records', 'github', 'Hardt-LLC/hum', commit, 'lib/hum_records');
  for (let i = 0; i < 2; i++) {
    if (i) { rmSync(path('hum_packages'), { recursive: true }); ok('restore'); }
    const bytes = readFileSync(path('hum_packages/hum_records/src/lib.rt'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), 'f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db');
    ok('verify');
  }
});
