// Run against a completed export. Compare delivered starter trees with the
// public generator, including embedded links and optional adapter metadata.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliFiles, createProject, starters } from '../host/new.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = join(root, '.hum/site');
function unpack(name, dir) {
  mkdirSync(dir);
  execFileSync('tar', ['-xzf', join(site, `hum-${name}.tar.gz`), '-C', dir]);
}
function compare(want, got, relative = '') {
  const names = readdirSync(join(want, relative)).sort();
  assert.deepEqual(readdirSync(join(got, relative)).sort(), names, relative);
  for (const name of names) {
    const file = join(relative, name), a = join(want, file), b = join(got, file);
    const before = lstatSync(a), after = lstatSync(b);
    if (before.isDirectory()) {
      assert.ok(after.isDirectory(), file);
      compare(want, got, file);
    } else if (before.isSymbolicLink()) {
      assert.ok(after.isSymbolicLink(), file);
      assert.equal(readlinkSync(b), readlinkSync(a), file);
    } else {
      assert.ok(after.isFile(), file);
      assert.equal(Boolean(after.mode & 0o100), Boolean(before.mode & 0o100), file);
      if (file.endsWith('.json')) assert.deepEqual(JSON.parse(readFileSync(b)), JSON.parse(readFileSync(a)), file);
      else assert.deepEqual(readFileSync(b), readFileSync(a), file);
    }
  }
}

const revision = readFileSync(join(site, 'REVISION'), 'utf8').trim();
const dist = join(site, 'builds', revision);
const cli = join(dist, `hum-${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`);

test('the site ships real, pinned executables for both architectures on macOS and Linux', () => {
  const sums = readFileSync(join(dist, 'SHA256SUMS'), 'utf8');
  const installer = readFileSync(join(site, 'install.sh'), 'utf8');
  assert.match(revision, /^(local|[0-9a-f]{40})$/);
  assert.ok(installer.includes(`https://hardt-llc.github.io/hum/builds/${revision}/`));
  // The offline installer tests bypass curl. Check its actual download budget
  // against each shipped asset, including platforms larger than the build host.
  const max = installer.match(/--max-filesize\s+"?\$(\w+)"?/);
  assert.ok(max, 'expected a bounded installer download');
  for (const [os, arch, cpu] of [
    ['darwin','arm64',0x100000c], ['darwin','amd64',0x1000007],
    ['linux','arm64',183], ['linux','amd64',62],
  ]) {
    const name = `hum-${os}-${arch}`;
    const bytes = readFileSync(join(dist, name));
    if (os === 'darwin') {
      assert.equal(bytes.readUInt32LE(0), 0xfeedfacf);
      assert.equal(bytes.readUInt32LE(4), cpu);
    } else {
      assert.equal(bytes.readUInt32BE(0), 0x7f454c46);
      assert.equal(bytes.readUInt16LE(18), cpu);
    }
    const sum = createHash('sha256').update(bytes).digest('hex');
    assert.ok(sums.includes(`${sum}  ${name}\n`));
    assert.ok(installer.includes(`${os}-${arch}) expected=${sum} ${max[1]}=${bytes.length} ;;`), name);
  }
  assert.ok(execFileSync(cli, ['--version'], {encoding:'utf8'}).trimEnd().endsWith(`+${revision}`));
});

test('the source archive includes reviewed inputs and embed links', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-source-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  execFileSync('tar', ['-xzf', join(site, 'hum.tar.gz'), '-C', dir]);
  for (const file of cliFiles) assert.ok(lstatSync(join(dir, file)).isFile(), file);
  for (const [name, app] of starters) for (const file of app.embed ?? []) {
    assert.equal(readlinkSync(join(dir, 'examples', name, 'src', file)), `../${file}`);
  }
});

for (const [example, app] of starters) {
  const cases = [];
  if (app.archive) cases.push([app.archive, false]);
  if (app.native) cases.push([app.native, true]);
  for (const [name, native] of cases) test(`hum-${name}.tar.gz matches a fresh standalone project`, t => {
    const temp = mkdtempSync(join(tmpdir(), 'hum-download-'));
    t.after(() => rmSync(temp, {recursive:true, force:true}));
    const generated = join(temp, 'generated'), downloaded = join(temp, 'downloaded');
    if (native) execFileSync(join(root, 'hum'), ['new', '--native', ...(name === 'native' ? [] : [`--${name.slice(7)}`]), generated]);
    else createProject(generated, example);
    execFileSync(cli, ['verify', join(site, `hum-${name}.tar.gz`)], {env:{PATH:''}});
    unpack(name, downloaded);
    compare(generated, downloaded);
  });
}
