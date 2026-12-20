import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProject } from '../host/new.mjs';

const generator = fileURLToPath(new URL('../host/new.mjs', import.meta.url));

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-new-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the CLI creates an independent starter relative to the caller', t => {
  const cwd = workspace(t);
  execFileSync(fileURLToPath(new URL('../hum', import.meta.url)), ['new', 'first project'], { cwd });
  const project = join(cwd, 'first project');
  accessSync(join(project, 'hum'), constants.X_OK);
  for (const file of ['hum', 'host/export.mjs', 'host/watch.mjs', 'lib/hum/src/tests.rt', 'lib/hum/src/route.rt', 'web/machine.js', 'app/BUILD.bazel', 'app/app.css', 'app/src/main.rt']) {
    const stat = lstatSync(join(project, file));
    assert.ok(stat.isFile(), file);
    assert.equal(stat.nlink, 1, file);
  }
  for (const file of ['.git', '.github', '.hum', 'node_modules', 'tests', 'site', 'examples', 'host/new.mjs', 'package.json', 'README.md', 'web/emu.wasm']) {
    assert.throws(() => lstatSync(join(project, file)), { code: 'ENOENT' }, file);
  }
});

test('a SQL starter rejects unknown adapters without sending them to npm', t => {
  const cwd = workspace(t);
  const hum = fileURLToPath(new URL('../hum', import.meta.url));
  execFileSync(hum, ['new', '--sql', 'shift'], {cwd});
  const project = join(cwd, 'shift');
  assert.throws(() => execFileSync('./hum', ['add', 'pg@latest'], {cwd: project, stdio: 'pipe'}), {status: 2});
  assert.throws(() => lstatSync(join(project, 'host/package.json')), {code: 'ENOENT'});
  assert.throws(() => execFileSync(hum, ['new', '--sql', '--server', 'another'], {cwd, stdio: 'pipe'}), {status: 1});
  assert.throws(() => lstatSync(join(cwd, 'another')), {code: 'ENOENT'});
});

test('a symlinked checkout runs the generator instead of silently exiting', t => {
  const cwd = workspace(t);
  const checkout = join(cwd, 'Hum checkout');
  symlinkSync(fileURLToPath(new URL('../', import.meta.url)), checkout, 'dir');
  execFileSync(join(checkout, 'hum'), ['new', 'score'], { cwd });
  accessSync(join(cwd, 'score/hum'), constants.X_OK);
  assert.equal(readFileSync(join(cwd, 'score/app/src/main.rt'), 'utf8'),
    readFileSync(join(checkout, 'examples/counter/src/main.rt'), 'utf8'));
});

test('existing directories, files and links are left untouched', t => {
  const cwd = workspace(t);
  const dir = join(cwd, 'existing');
  mkdirSync(dir);
  const file = join(dir, 'notes');
  writeFileSync(file, 'keep');
  const link = join(cwd, 'alias');
  const dangling = join(cwd, 'dangling');
  symlinkSync(dir, link, 'dir');
  symlinkSync(join(cwd, 'missing'), dangling, 'dir');

  for (const path of [dir, file, link, dangling]) assert.throws(() => createProject(path));
  assert.deepEqual(readdirSync(dir), ['notes']);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  assert.equal(readlinkSync(link), dir);
  assert.equal(readlinkSync(dangling), join(cwd, 'missing'));
  assert.throws(() => lstatSync(join(cwd, 'missing')), { code: 'ENOENT' });
});

test('an incomplete template leaves no partial project', async t => {
  const cwd = workspace(t);
  const host = join(cwd, 'host');
  mkdirSync(host);
  const script = join(host, 'new.mjs');
  copyFileSync(generator, script);
  writeFileSync(join(cwd, '.bazelrc'), '');
  const template = await import(pathToFileURL(script).href);
  const destination = join(cwd, 'project');
  assert.throws(() => template.createProject(destination));
  assert.throws(() => lstatSync(destination), { code: 'ENOENT' });
});
