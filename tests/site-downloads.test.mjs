// Run against a completed export. Compare delivered starter trees with the
// public generator, including embedded links and optional adapter metadata.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('published CLI and source archives include reviewed inputs and embed links', t => {
  const members = execFileSync('tar', ['-tzf', join(site, 'hum-cli.tar.gz')], {encoding:'utf8'}).trimEnd().split('\n');
  assert.deepEqual(members.sort(), [...cliFiles].sort());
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
  if (app.native) cases.push([app.archive ? `native-${app.archive}` : 'native', true]);
  for (const [name, native] of cases) test(`hum-${name}.tar.gz matches a fresh standalone project`, t => {
    const temp = mkdtempSync(join(tmpdir(), 'hum-download-'));
    t.after(() => rmSync(temp, {recursive:true, force:true}));
    const generated = join(temp, 'generated'), downloaded = join(temp, 'downloaded');
    if (native) execFileSync(join(root, 'hum'), ['new', '--native', ...(app.archive ? [`--${app.archive}`] : []), generated]);
    else createProject(generated, example);
    unpack(name, downloaded);
    compare(generated, downloaded);
  });
}
