import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cliFiles, createProject } from '../host/new.mjs';

const generator = fileURLToPath(new URL('../host/new.mjs', import.meta.url));
const installer = fileURLToPath(new URL('../install-hum.py', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const version = 'v0.1.0-alpha.32';

function archive(dir, base, files) {
  const file = join(dir, 'hum-cli.tar.gz');
  execFileSync('tar', ['-czf', file, '--', ...files], {cwd: base, env: {...process.env, COPYFILE_DISABLE: '1'}});
  return {file, digest: createHash('sha256').update(readFileSync(file)).digest('hex')};
}

function install(home, asset, prefix = join(home, '.local')) {
  return execFileSync('python3', [installer, '--prefix', prefix, '--archive', asset.file, '--sha256', asset.digest],
    {cwd: home, env: {...process.env, HOME: home}, encoding: 'utf8', stdio: 'pipe'});
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-new-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a verified offline CLI creates a jobs app outside the install prefix', t => {
  const home = workspace(t);
  const asset = archive(home, root, cliFiles);
  const prefix = join(home, "a user's tools");
  install(home, asset, prefix);
  const cli = join(prefix, 'bin/hum');
  assert.equal(execFileSync(cli, ['--version'], {encoding: 'utf8'}).trim(), version);
  rmSync(asset.file);
  const caller = join(home, 'workspace');
  mkdirSync(caller);
  execFileSync(cli, ['new', '--jobs', 'report queue'], {cwd: caller});
  const project = join(caller, 'report queue');
  accessSync(join(project, 'hum'), constants.X_OK);
  assert.equal(readFileSync(join(project, 'app/src/main.rt'), 'utf8'), readFileSync(join(root, 'examples/jobs/src/main.rt'), 'utf8'));
  assert.equal(existsSync(join(project, 'app/app.css')), false);
  assert.equal(JSON.parse(readFileSync(join(project, 'host/runtime-lock.json'))).packages[''].devDependencies, undefined);
});

test('installed starter previews refuse occupied paths and pin only requested database dependencies offline', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const run = (...args) => execFileSync(join(home, '.local/bin/hum'), ['new', ...args], {cwd:home, encoding:'utf8', stdio:'pipe'});
  assert.match(run('--list'), /--native/);
  assert.match(run('--native', '--dry-run', 'listener'), /\.\/hum dev/);
  assert.equal(existsSync(join(home, 'listener')), false);
  run('--native', 'listener');
  assert.throws(() => run('--native', '--dry-run', 'listener'), /already exists/i);
  for (const args of [['--native','--postgres'], ['--api','--postgres','--postgres'], ['--list','--ci']]) {
    assert.throws(() => run(...args, 'bad'), /usage/i);
    assert.equal(existsSync(join(home, 'bad')), false);
  }
  run('--postgres', '--ci', '--api', 'records');
  const host = join(home, 'records/host');
  assert.equal(existsSync(join(host, 'node_modules')), false);
  const lock = JSON.parse(readFileSync(join(host, 'package-lock.json')));
  const pins = JSON.parse(readFileSync(join(root, 'package-lock.json'))).packages;
  assert.deepEqual(lock.packages[''].dependencies, {pg:pins['node_modules/pg'].version, 'pg-protocol':pins['node_modules/pg-protocol'].version});
  for (const name of ['node_modules/pg', 'node_modules/pg-protocol']) assert.equal(lock.packages[name].integrity, pins[name].integrity);
});

test('native projects work outside the installation without a JavaScript runtime or hosted credentials', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // Deliberately omit node, npm, Python and Docker. Scaffolding is offline.
  for (const name of ['bash','dirname','mkdir','rm','rmdir','chmod','cat','ln','sed','basename','cp']) {
    symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${name}`], {encoding:'utf8'}).trim(), join(bin, name));
  }
  const env = {PATH:bin, HOME:home};
  const run = (...args) => execFileSync(join(home, '.local/bin/hum'), ['new', ...args], {cwd:home, env, encoding:'utf8', stdio:'pipe'});
  assert.match(run('--list'), /--native/);
  for (const [flag, example] of [['', 'native'], ['--api','api'], ['--sql','dispatch'], ['--jobs','jobs'], ['--triage','triage'], ['--relay','relay'], ['--server','server'], ['--oncall','oncall'], ['--roster','roster']]) {
    const dir = join(home, `my ${example}`);
    run(...(flag ? [flag] : []), '--native', '--ci', dir);
    accessSync(join(dir, 'hum'), constants.X_OK);
    accessSync(join(dir, '.github/workflows/hum.yml'));
    assert.equal(readFileSync(join(dir,'app/src/main.rt'),'utf8'), readFileSync(join(root, 'examples',example,'src/main.rt'),'utf8'));
    if (example === 'api') accessSync(join(dir,'lib/hum_records/src/lib.rt'));
    if (['server','dispatch','triage','relay','oncall','roster'].includes(example)) assert.equal(readlinkSync(join(dir,'app/src/app.css')), '../app.css');
    if (example === 'roster') accessSync(join(dir,'app/src/pages.rt'));
    if (example === 'relay') {
      assert.equal(readlinkSync(join(dir, 'app/src/app.js')), '../app.js');
      assert.deepEqual(readFileSync(join(dir, 'app/src/app.js')), readFileSync(join(root, 'examples/relay/app.js')));
    }
    if (example === 'triage') accessSync(join(dir,'app/src/billing.rt'));
    const scripts = readdirSync(dir,{recursive:true}).filter(path => /\.[cm]?js$|package(-lock)?\.json$/.test(path)).sort();
    assert.deepEqual(scripts, example === 'relay' ? ['app/app.js','app/src/app.js'] : []);
  }
  const dir = join(home, 'my server');
  symlinkSync('not-created', join(home, 'dangling'));
  for (const args of [['--fieldnotes','bad'],['--server','--sql','bad'],['--native','bad'], ['--dry-run','dangling'], [dir]]) {
    assert.throws(() => run('--native', ...args), /usage|already exists/i);
  }
  assert.equal(existsSync(join(home,'bad')), false);
  rmSync(join(home, '.local'), {recursive:true});
  for (const command of ['serve','dev','watch']) {
    assert.throws(() => execFileSync('./hum',[command],{cwd:dir, env:{...env,HUM_KEYS:'private'},stdio:'pipe'}), /HUM_NATIVE_KEYS/);
  }
  assert.throws(() => execFileSync('./hum',['migrate'],{cwd:dir, env, stdio:'pipe'}), /hosted/i);
});

test('native generation refuses linked inputs and removes only the new project', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  // Switch a parent alias after the project has been claimed, then fail
  // mid-copy. Cleanup must stay in the original directory.
  for (const name of ['one','two/listener','bin']) mkdirSync(join(home,name), {recursive:true});
  symlinkSync('one', join(home,'current'));
  writeFileSync(join(home,'two/listener/hum'), 'existing project');
  writeFileSync(join(home,'bin/cat'), `#!/bin/sh
rm "$HOME/current" && ln -s two "$HOME/current"
exit 23
`, {mode:0o755});
  assert.throws(() => execFileSync(join(home,'.local/bin/hum'), ['new','--native','current/listener'],
    {cwd:home, env:{...process.env, HOME:home, PATH:join(home,'bin') + ':' + process.env.PATH}, stdio:'pipe'}), {status:23});
  assert.equal(readlinkSync(join(home,'current')), 'two');
  assert.equal(existsSync(join(home,'one/listener')), false);
  assert.equal(readFileSync(join(home,'two/listener/hum'),'utf8'), 'existing project');
  const source = join(home,'.local/share/hum',version,'examples/native/src/main.rt');
  rmSync(source);
  symlinkSync(join(root,'examples/native/src/main.rt'),source);
  const cli = join(home,'.local/bin/hum');
  assert.throws(() => execFileSync(cli,['new','--native','listener'],{cwd:home,stdio:'pipe'}), /regular file/i);
  assert.equal(existsSync(join(home,'listener')), false);
});

test('installed resource generation keeps the caller directory and never runs its launcher', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const cwd = join(home, 'work space');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'hum'), '#!/bin/sh\nexit 42\n', {mode: 0o755});
  const cli = join(home, '.local/bin/hum');
  const args = ['generate', 'resource', 'tickets', 'title:text', 'active:bool', '--ci'];
  execFileSync(cli, [...args, '--dry-run'], {cwd});
  assert.equal(existsSync(join(cwd, 'tickets')), false);
  execFileSync(cli, args, {cwd});
  const project = join(cwd, 'tickets');
  accessSync(join(project, 'hum'), constants.X_OK);
  accessSync(join(project, '.github/workflows/hum.yml'));
  accessSync(join(project, 'tests/resource.test.mjs'));
  assert.equal(existsSync(join(project, 'tests/records.test.mjs')), false);
  assert.throws(() => execFileSync(cli, args, {cwd, stdio:'pipe'}), /already exists/i);
});

test('installed On-call starter rejects ambiguous or unsupported script configuration before launch', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const cwd = join(home, 'oncall');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--oncall', '--postgres', cwd]);
  rmSync(join(home, '.local'), {recursive:true});
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HUM_')));
  for (const settings of [{HUM_VISITS:'yes'}, {HUM_VISITS:'1', HUM_PAGE_SCRIPT:join(cwd,'app/app.js')}]) {
    assert.throws(() => execFileSync('./hum', ['serve'], {cwd, env:{...env, ...settings}, stdio:'pipe'}), /HUM_VISITS/);
  }
  assert.throws(() => execFileSync('./hum', ['release','--native'], {cwd, env:{...env, HUM_VISITS:'1'}, stdio:'pipe'}), /HUM_VISITS/);
});

test('a Triage starter restores pinned libraries after the installed generator is gone', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const cwd = join(home, 'inbox');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--triage', cwd]);
  rmSync(join(home, '.local'), {recursive:true});
  const packages = (...args) => execFileSync('./hum', ['package', ...args], {cwd, encoding:'utf8'});
  packages('install', 'hum_records', '0.1.0-alpha.10');
  packages('update', 'hum_records', '0.1.0-alpha.11');
  packages('install', 'hum_csv', '0.1.0');
  packages('install', 'hum_pagination', '0.1.0');
  packages('install', 'hum_keyset', '0.1.0');
  packages('install', 'hum_selection', '0.1.0');
  rmSync(join(cwd, 'hum_packages'), {recursive:true});
  packages('restore');
  packages('verify');
  for (const name of ['hum_records', 'hum_csv', 'hum_pagination', 'hum_keyset', 'hum_selection']) {
    assert.deepEqual(readFileSync(join(cwd, 'hum_packages', name, 'src/lib.rt')), readFileSync(join(root, 'lib', name, 'src/lib.rt')));
  }
});

test('private CLI files do not hide the build inputs from Docker or override a private caller mask', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const cli = join(home, '.local/bin/hum');
  for (const mask of ['022', '077']) {
    const dir = join(home, `project-${mask}`);
    execFileSync('/bin/sh', ['-c', 'umask "$1"; exec "$2" new --jobs "$3"', 'sh', mask, cli, dir]);
    const mode = path => lstatSync(join(dir, path)).mode;
    for (const path of ['.', 'app', 'app/src', 'lib/hum/src']) {
      assert.equal(mode(path) & 0o055, mask === '022' ? 0o055 : 0, path);
    }
    for (const path of ['MODULE.bazel', '.bazelrc', 'app/BUILD.bazel', 'app/src/main.rt', 'lib/hum/src/lib.rt']) {
      assert.equal(mode(path) & 0o044, mask === '022' ? 0o044 : 0, path);
    }
    accessSync(join(dir, 'hum'), constants.X_OK);
  }
});

test('release checksum files support offline preflight without claiming an install', t => {
  const home = workspace(t);
  const {file, digest} = archive(home, root, cliFiles);
  const sums = join(home, 'hum-cli.tar.gz.sha256');
  const run = (...args) => execFileSync('python3', [installer, '--archive', file, '--sha256-file', sums, ...args],
    {cwd:home, env:{...process.env, HOME:home}, encoding:'utf8', stdio:'pipe'});
  for (const contents of [`${digest}  other.tar.gz\n`, `${digest}  hum-cli.tar.gz\n${digest}  hum-cli.tar.gz\n`, `${'0'.repeat(64)}  hum-cli.tar.gz\n`]) {
    writeFileSync(sums, contents);
    assert.throws(() => run('--verify-only'));
  }
  writeFileSync(sums, `${digest}  hum-cli.tar.gz\n`);
  assert.match(run('--verify-only'), /Verified Hum/);
  assert.throws(() => run('--sha256', digest));
  assert.equal(existsSync(join(home, '.local')), false);
  run();
  const cli = join(home, '.local/bin/hum');
  assert.equal(execFileSync(cli, ['--version'], {encoding:'utf8'}).trim(), version);
  const incomplete = archive(home, root, cliFiles.filter(path => path !== 'lib/hum/src/native/control.rt'));
  writeFileSync(sums, `${incomplete.digest}  hum-cli.tar.gz\n`);
  assert.throws(() => run('--verify-only'), /missing lib\/hum\/src\/native\/control.rt/);
  assert.equal(execFileSync(cli, ['--version'], {encoding:'utf8'}).trim(), version);
});

test('an invalid digest fails before publishing any install', t => {
  const home = workspace(t);
  writeFileSync(join(home, 'hum-cli.tar.gz'), 'not an archive');
  assert.throws(() => install(home, {file: join(home, 'hum-cli.tar.gz'), digest: '0'.repeat(64)}), /checksum mismatch/i);
  assert.equal(existsSync(join(home, '.local')), false);
});

test('verified archives cannot install links or leave a partial command', t => {
  const home = workspace(t);
  writeFileSync(join(home, 'notes'), 'keep');
  symlinkSync('../notes', join(home, 'hum'));
  const asset = archive(home, home, ['hum']);
  assert.throws(() => install(home, asset), /regular file/i);
  assert.equal(readFileSync(join(home, 'notes'), 'utf8'), 'keep');
  assert.equal(existsSync(join(home, '.local/bin/hum')), false);
  assert.equal(existsSync(join(home, '.local/share/hum', version)), false);
});

test('installation refuses an occupied command, unsafe prefix, and existing payload', t => {
  const home = workspace(t);
  const asset = archive(home, root, ['hum']);
  const prefix = join(home, '.local');
  const bin = join(prefix, 'bin');
  mkdirSync(bin, {recursive: true});
  const cli = join(bin, 'hum');
  symlinkSync(join(home, 'missing'), cli);
  assert.throws(() => install(home, asset), /already exists/i);
  assert.equal(readlinkSync(cli), join(home, 'missing'));
  assert.equal(existsSync(join(prefix, 'share/hum', version)), false);
  rmSync(cli);
  chmodSync(bin, 0o777);
  try { assert.throws(() => install(home, asset), /permissions/i); } finally { chmodSync(bin, 0o700); }
  rmSync(bin, {recursive: true});
  symlinkSync(home, bin, 'dir');
  assert.throws(() => install(home, asset), /directory/i);
  assert.equal(existsSync(join(home, 'hum')), false);
  rmSync(bin);
  const payload = join(prefix, 'share/hum', version);
  mkdirSync(payload, {recursive: true});
  writeFileSync(join(payload, 'notes'), 'keep');
  assert.throws(() => install(home, asset), /already exists/i);
  assert.equal(readFileSync(join(payload, 'notes'), 'utf8'), 'keep');
  assert.equal(existsSync(cli), false);
});

test('the CLI creates an independent starter relative to the caller', async t => {
  const cwd = workspace(t);
  execFileSync(fileURLToPath(new URL('../hum', import.meta.url)), ['new', 'first project'], { cwd });
  const project = join(cwd, 'first project');
  accessSync(join(project, 'hum'), constants.X_OK);
  for (const file of ['hum', 'host/export.mjs', 'host/watch.mjs', 'lib/hum/src/tests.rt', 'lib/hum/src/route.rt', 'web/machine.js', 'app/BUILD.bazel', 'app/app.css', 'app/src/main.rt']) {
    const stat = lstatSync(join(project, file));
    assert.ok(stat.isFile(), file);
    assert.equal(stat.nlink, 1, file);
  }
  for (const file of ['.git', '.github', '.hum', 'node_modules', 'tests', 'site', 'examples', 'host/new.mjs', 'package.json', 'README.md']) {
    assert.throws(() => lstatSync(join(project, file)), { code: 'ENOENT' }, file);
  }
  const {emulator} = await import(pathToFileURL(join(project, 'host/export.mjs')).href);
  const wasm = join(project, 'web/emu.wasm');
  const bytes = emulator();
  assert.ok(WebAssembly.validate(bytes));
  assert.deepEqual(bytes, readFileSync(join(root, 'web/emu.wasm')));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(wasm, bytes);
  assert.throws(emulator, /checksum mismatch/);
});

test('the installed server starter embeds edits to the hosted stylesheet', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const project = join(home, 'board');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--server', project]);
  const css = join(project, 'app/app.css');
  writeFileSync(css, 'body { color: navy; }');
  assert.equal(readFileSync(join(project, 'app/src/app.css'), 'utf8'), 'body { color: navy; }');
});

test('the installed API starter includes its library and only opts into CI on request', t => {
  const home = workspace(t);
  install(home, archive(home, root, cliFiles));
  const cli = join(home, '.local/bin/hum');
  const project = join(home, 'api');
  execFileSync(cli, ['new', '--api', '--ci', project]);
  for (const file of ['lib/hum_records/BUILD.bazel', 'lib/hum_records/src/lib.rt', 'tests/records.test.mjs', '.github/workflows/hum.yml']) {
    assert.ok(lstatSync(join(project, file)).isFile());
  }
  const occupied = join(home, 'bad-options');
  assert.throws(() => execFileSync(cli, ['new', '--api', '--sql', occupied], {stdio: 'pipe'}), {status: 1});
  assert.equal(existsSync(occupied), false);
});
test('a freshly generated Relay project can restore its required adapter in CI without a prior local install', t => {
  const project = createProject(join(workspace(t), 'room'), 'relay', true);
  const manifest = JSON.parse(readFileSync(join(project, 'host/package.json')));
  const lock = JSON.parse(readFileSync(join(project, 'host/package-lock.json')));
  const pinned = JSON.parse(readFileSync(join(root, 'package-lock.json'))).packages['node_modules/ws'];
  assert.deepEqual(manifest.dependencies, {ws:pinned.version});
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(lock.packages['node_modules/ws'].integrity, pinned.integrity);
  assert.equal(existsSync(join(project, 'host/node_modules')), false);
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
  copyFileSync(join(root, 'host/adapters.mjs'), join(host, 'adapters.mjs'));
  for (const file of ['native.files','hosted.files','starters.json']) copyFileSync(join(root, 'host', file), join(host, file));
  writeFileSync(join(cwd, '.bazelrc'), '');
  const template = await import(pathToFileURL(script).href);
  const destination = join(cwd, 'project');
  assert.throws(() => template.createProject(destination));
  assert.throws(() => lstatSync(destination), { code: 'ENOENT' });
});
