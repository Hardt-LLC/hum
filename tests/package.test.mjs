import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../host/package.mjs', import.meta.url));
const pkg = 'hum_packages/notices';
const src = 'snapshots/notices';
const lock = 'hum-packages.lock';
const commit = '63227cda8dea90f99c4bf3866ff692f5847fc8be';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hum-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (...names) => join(root, ...names);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 90_000 });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const fail = (...args) => { const r = run(...args); assert.equal(r.status, 1, r.stderr); return r.stderr; };
  mkdirSync(path(src, 'src/text'), { recursive: true });
  writeFileSync(path(src, 'src/lib.rt'), 'mod text;\n');
  writeFileSync(path(src, 'src/text/notice.rt'), 'pub const BODY: &str = "Notice";\n');
  writeFileSync(path(src, 'BUILD.bazel'), 'fail("must never be consumed")\n');
  writeFileSync(path(src, 'setup.sh'), 'exit 1\n');
  const install = () => ok('install', 'notices', 'local', src);
  return { path, ok, fail, install };
}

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
