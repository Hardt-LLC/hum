import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProject } from '../host/new.mjs';
import { asset, distribution, install } from './installed-cli.mjs';

const generator = fileURLToPath(new URL('../host/new.mjs', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));

function workspace(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hum-new-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a verified offline CLI creates a jobs app outside the install prefix', t => {
  const home = workspace(t);
  const prefix = join(home, "a user's tools");
  install(home, '--prefix', prefix);
  const cli = join(prefix, 'bin/hum');
  assert.ok(lstatSync(cli).isFile());
  assert.deepEqual(readFileSync(cli), readFileSync(join(distribution(), asset)));
  assert.equal(existsSync(join(prefix, 'share')), false);
  assert.match(execFileSync(cli, ['--version'], {encoding: 'utf8'}), /^v[0-9].+/);
  const caller = join(home, 'workspace');
  mkdirSync(caller);
  execFileSync(cli, ['new', '--hosted', '--jobs', 'report queue'], {cwd: caller});
  const project = join(caller, 'report queue');
  accessSync(join(project, 'hum'), constants.X_OK);
  assert.equal(readFileSync(join(project, 'app/src/main.rt'), 'utf8'), readFileSync(join(root, 'examples/jobs/src/main.rt'), 'utf8'));
  assert.equal(existsSync(join(project, 'app/app.css')), false);
  assert.equal(JSON.parse(readFileSync(join(project, 'host/runtime-lock.json'))).packages[''].devDependencies, undefined);
});

test('installed starter previews refuse occupied paths and pin only requested database dependencies offline', t => {
  const home = workspace(t);
  install(home);
  const run = (...args) => execFileSync(join(home, '.local/bin/hum'), ['new', ...args], {cwd:home, encoding:'utf8', stdio:'pipe'});
  assert.match(run('--list'), /--native/);
  assert.match(run('--native', '--dry-run', 'listener'), /\.\/hum dev/);
  assert.equal(existsSync(join(home, 'listener')), false);
  run('--native', 'listener');
  assert.throws(() => run('--native', '--dry-run', 'listener'), /already exists/i);
  for (const args of [['--native','--postgres'], ['--api','--postgres'], ['--hosted','--api','--postgres','--postgres'], ['--api','--hosted'], ['--list','--ci']]) {
    assert.throws(() => run(...args, 'bad'), /usage|invalid|requires --hosted/i);
    assert.equal(existsSync(join(home, 'bad')), false);
  }
  run('--hosted', '--postgres', '--ci', '--api', 'records');
  const host = join(home, 'records/host');
  assert.equal(existsSync(join(host, 'node_modules')), false);
  const lock = JSON.parse(readFileSync(join(host, 'package-lock.json')));
  const pins = JSON.parse(readFileSync(join(root, 'package-lock.json'))).packages;
  assert.deepEqual(lock.packages[''].dependencies, {pg:pins['node_modules/pg'].version, 'pg-protocol':pins['node_modules/pg-protocol'].version});
  for (const name of ['node_modules/pg', 'node_modules/pg-protocol']) assert.equal(lock.packages[name].integrity, pins[name].integrity);
});

test('native projects work outside the installation without a JavaScript runtime or hosted credentials', t => {
  const home = workspace(t);
  install(home);
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // Deliberately omit node, npm, Python and Docker. Scaffolding is offline.
  for (const name of ['bash','dirname','mkdir','rm','rmdir','chmod','cat','ln','sed','basename','cp']) {
    symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${name}`], {encoding:'utf8'}).trim(), join(bin, name));
  }
  const env = {PATH:bin, HOME:home};
  const run = (...args) => execFileSync(join(home, '.local/bin/hum'), ['new', ...args], {cwd:home, env, encoding:'utf8', stdio:'pipe'});
  assert.match(run('--list'), /--native/);
  for (const [flag, example] of [['', 'native'], ['--api','api'], ['--sql','dispatch'], ['--fieldnotes','fieldnotes'], ['--jobs','jobs'], ['--triage','triage'], ['--relay','relay'], ['--server','server'], ['--oncall','oncall'], ['--roster','roster']]) {
    const dir = join(home, `my ${example}`);
    run(...(flag ? [flag] : []), '--ci', dir);
    accessSync(join(dir, 'hum'), constants.X_OK);
    accessSync(join(dir, '.github/workflows/hum.yml'));
    assert.equal(readFileSync(join(dir,'app/src/main.rt'),'utf8'), readFileSync(join(root, 'examples',example,'src/main.rt'),'utf8'));
    if (example === 'api') accessSync(join(dir,'lib/hum_records/src/lib.rt'));
    if (['server','dispatch','triage','fieldnotes','relay','oncall','roster'].includes(example)) assert.equal(readlinkSync(join(dir,'app/src/app.css')), '../app.css');
    if (example === 'roster') accessSync(join(dir,'app/src/pages.rt'));
    if (example === 'relay') {
      assert.equal(readlinkSync(join(dir, 'app/src/app.js')), '../app.js');
      assert.deepEqual(readFileSync(join(dir, 'app/src/app.js')), readFileSync(join(root, 'examples/relay/app.js')));
    }
    if (example === 'triage') {
      accessSync(join(dir,'app/src/billing.rt'));
      accessSync(join(dir,'AGENTS.md'));
    }
    const scripts = readdirSync(dir,{recursive:true}).filter(path => /\.[cm]?js$|package(-lock)?\.json$/.test(path)).sort();
    assert.deepEqual(scripts, example === 'relay' ? ['app/app.js','app/src/app.js'] : []);
  }
  const dir = join(home, 'my server');
  symlinkSync('not-created', join(home, 'dangling'));
  for (const args of [['--server','--sql','bad'],['--native','bad'], ['--dry-run','dangling'], [dir]]) {
    assert.throws(() => run('--native', ...args), /usage|already exists/i);
  }
  assert.equal(existsSync(join(home,'bad')), false);
  rmSync(join(home, '.local'), {recursive:true});
  for (const command of ['serve','dev','watch']) {
    assert.throws(() => execFileSync('./hum',[command],{cwd:dir, env:{...env,HUM_KEYS:'private'},stdio:'pipe'}), /HUM_NATIVE_KEYS/);
  }
  assert.throws(() => execFileSync('./hum',['migrate'],{cwd:dir, env, stdio:'pipe'}), /hosted/i);
});

test('checkout generation removes only the claimed project if a parent link changes', t => {
  const home = workspace(t);
  install(home);
  // Switch a parent alias after the project has been claimed, then fail
  // mid-copy. Cleanup must stay in the original directory.
  for (const name of ['one','two/listener','bin']) mkdirSync(join(home,name), {recursive:true});
  symlinkSync('one', join(home,'current'));
  writeFileSync(join(home,'two/listener/hum'), 'existing project');
  writeFileSync(join(home,'bin/cat'), `#!/bin/sh
rm "$HOME/current" && ln -s two "$HOME/current"
exit 23
`, {mode:0o755});
  assert.throws(() => execFileSync(join(root,'hum'), ['new','--native','current/listener'],
    {cwd:home, env:{...process.env, HOME:home, PATH:join(home,'bin') + ':' + process.env.PATH}, stdio:'pipe'}), {status:23});
  assert.equal(readlinkSync(join(home,'current')), 'two');
  assert.equal(existsSync(join(home,'one/listener')), false);
  assert.equal(readFileSync(join(home,'two/listener/hum'),'utf8'), 'existing project');
  assert.throws(() => execFileSync(join(home,'.local/bin/hum'), ['new','--native','current/other'],
    {cwd:home,stdio:'pipe'}), /not a link/);
  assert.equal(existsSync(join(home,'two/other')), false);
});

test('installed resource generation keeps the caller directory and never runs its launcher', t => {
  const home = workspace(t);
  install(home);
  const cwd = join(home, 'work space');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'hum'), '#!/bin/sh\nexit 42\n', {mode: 0o755});
  const cli = join(home, '.local/bin/hum');
  execFileSync(cli, ['generate', 'resource', 'alerts', 'active:bool'], {cwd});
  accessSync(join(cwd, 'alerts/app/src/schema.sql'));
  assert.equal(existsSync(join(cwd, 'alerts/host/sql.mjs')), false);
  const args = ['generate', '--hosted', 'resource', 'tickets', 'title:text', 'active:bool', '--ci'];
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
  install(home);
  const cwd = join(home, 'oncall');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--hosted', '--oncall', '--postgres', cwd]);
  rmSync(join(home, '.local'), {recursive:true});
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HUM_')));
  for (const settings of [{HUM_VISITS:'yes'}, {HUM_VISITS:'1', HUM_PAGE_SCRIPT:join(cwd,'app/app.js')}]) {
    assert.throws(() => execFileSync('./hum', ['serve'], {cwd, env:{...env, ...settings}, stdio:'pipe'}), /HUM_VISITS/);
  }
  assert.throws(() => execFileSync('./hum', ['release','--native'], {cwd, env:{...env, HUM_VISITS:'1'}, stdio:'pipe'}), /HUM_VISITS/);
});

test('a Triage starter restores pinned libraries after the installed generator is gone', t => {
  const home = workspace(t);
  install(home);
  const cwd = join(home, 'inbox');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--hosted', '--triage', cwd]);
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
  install(home);
  const cli = join(home, '.local/bin/hum');
  for (const mask of ['022', '077']) {
    const dir = join(home, `project-${mask}`);
    execFileSync('/bin/sh', ['-c', 'umask "$1"; exec "$2" new --hosted --jobs "$3"', 'sh', mask, cli, dir]);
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

test('only the pinned binary may be installed, before any project code runs', t => {
  const home = workspace(t);
  assert.match(install(home, '--verify-only'), /Verified/);
  assert.equal(existsSync(join(home, '.local')), false);
  const bad = join(home, asset);
  writeFileSync(bad, '#!/bin/sh\ntouch ran\n', {mode:0o755});
  const run = () => execFileSync('/bin/sh', [join(distribution(), 'install.sh'), '--offline', home],
    {cwd:home, env:{HOME:home, PATH:'/usr/bin:/bin'}, stdio:'pipe'});
  assert.throws(run, /checksum mismatch/i);
  assert.equal(existsSync(join(home, 'ran')), false);
  rmSync(bad);
  symlinkSync(join(distribution(), asset), bad);
  assert.throws(run, /regular file/);
  assert.equal(existsSync(join(home, '.local/bin/hum')), false);
});

test('the installed CLI verifies the whole starter including agent instructions before opening it', t => {
  const home = workspace(t);
  install(home);
  const cli = join(home, '.local/bin/hum');
  const name = 'hum-triage.tar.gz';
  const verify = () => execFileSync(cli, ['verify', name], {cwd:home, encoding:'utf8', env:{PATH:''}, stdio:'pipe'});
  copyFileSync(join(distribution(), name), join(home, name));
  assert.match(verify(), /Verified hum-triage/);
  execFileSync(cli, ['new', '--hosted', '--triage', 'team'], {cwd:home, env:{PATH:''}});
  const dir = join(home, 'team');
  assert.deepEqual(readFileSync(join(dir, 'AGENTS.md')), readFileSync(join(root, 'AGENTS.md')));
  writeFileSync(join(dir, 'AGENTS.md'), 'untrusted instructions');
  execFileSync('tar', ['-czf', join(home, name), 'AGENTS.md'], {cwd:dir});
  assert.throws(verify, /does not match/);
  copyFileSync(join(distribution(), 'hum-native-triage.tar.gz'), join(home, name));
  assert.throws(verify, /does not match/);
  rmSync(join(home, name));
  symlinkSync(join(distribution(), name), join(home, name));
  assert.throws(verify, /regular file/);
});

test('installation and updates preserve occupied commands, links and unsafe prefixes', t => {
  const home = workspace(t);
  const bin = join(home, '.local/bin'), cli = join(bin, 'hum');
  mkdirSync(bin, {recursive:true});
  symlinkSync(join(home, 'missing'), cli);
  assert.throws(() => install(home, '--upgrade'), /existing|replace|link/i);
  assert.equal(readlinkSync(cli), join(home, 'missing'));
  rmSync(cli);
  chmodSync(bin, 0o777);
  try { assert.throws(() => install(home), /permission/i); } finally { chmodSync(bin, 0o700); }
  rmSync(bin, {recursive:true});
  symlinkSync(home, bin, 'dir');
  assert.throws(() => install(home), /directory/i);
  assert.equal(existsSync(join(home, 'hum')), false);
  rmSync(bin);
  for (const path of ['/tmp', home + '/tools/../outside']) {
    assert.throws(() => install(home, '--prefix', path), /prefix/i);
  }
  install(home);
  assert.match(install(home), /already installed/i);
  assert.match(install(home, '--upgrade'), /already installed/i);
  writeFileSync(cli, 'my command');
  assert.throws(() => install(home, '--upgrade'), /replace|changed/i);
  assert.equal(readFileSync(cli, 'utf8'), 'my command');
});

test('explicit upgrade replaces only a matching previous installation and preserves a generated app', t => {
  const home = workspace(t);
  install(home);
  const cli = join(home, '.local/bin/hum');
  execFileSync(cli, ['new', '--triage', 'inbox'], {cwd:home});
  const instructions = join(home, 'inbox/AGENTS.md');
  writeFileSync(instructions, 'local edit');
  const previous = 'previous installation';
  writeFileSync(cli, previous);
  const digest = createHash('sha256').update(previous).digest('hex');
  writeFileSync(join(home, '.local/bin/.hum.sha256'), digest + '\n');
  assert.throws(() => install(home), /--upgrade/);
  assert.equal(readFileSync(cli, 'utf8'), previous);
  install(home, '--upgrade');
  assert.deepEqual(readFileSync(cli), readFileSync(join(distribution(), asset)));
  assert.equal(readFileSync(instructions, 'utf8'), 'local edit');
});

test('project upgrade never runs a local launcher or trusts project-supplied hashes', t => {
  const home = workspace(t);
  install(home);
  const cli = join(home, '.local/bin/hum'), cwd = join(home, 'inbox');
  const env = {HOME:home, PATH:'/no/tools'};
  execFileSync(cli, ['new', '--triage', '--ci', cwd], {env});
  const run = (...args) => execFileSync(cli, ['upgrade', '--json', ...args], {cwd, env, encoding:'utf8', stdio:'pipe'});
  const main = join(cwd, 'app/src/main.rt');
  writeFileSync(main, 'my edited app');
  writeFileSync(join(cwd, 'AGENTS.md'), 'my instructions');
  const current = JSON.parse(run('--apply'));
  assert.equal(current.code, 'current');
  assert.deepEqual(current.preserved, ['AGENTS.md']);
  const local = '#!/bin/sh\necho private-marker > executed\n';
  writeFileSync(join(cwd, 'hum'), local);
  writeFileSync(join(cwd, '.hum-version.json'), JSON.stringify({hum:createHash('sha256').update(local).digest('hex')}));
  for (const args of [[], ['--apply'], ['--apply', '--apply'], ['--force']]) {
    assert.throws(() => run(...args), err => {
      const report = JSON.parse(err.stdout);
      assert.equal(err.stderr, '');
      assert.equal(report.ok, false);
      assert.doesNotMatch(err.stdout, /private-marker|my instructions|my edited app/);
      if (args.length <= 1 && !args.includes('--force')) {
        assert.equal(err.status, 1);
        assert.deepEqual(report.conflicts, ['hum']);
      } else assert.equal(err.status, 2);
      return true;
    });
  }
  assert.equal(existsSync(join(cwd, 'executed')), false);
  assert.equal(readFileSync(join(cwd, 'hum'), 'utf8'), local);
  assert.equal(readFileSync(main, 'utf8'), 'my edited app');
  assert.equal(readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), 'my instructions');
  assert.equal(existsSync(join(cwd, '.hum-upgrade')), false);
});

test('project upgrade refuses linked framework paths, missing components and unfinished transactions', t => {
  const home = workspace(t);
  install(home);
  const cli = join(home, '.local/bin/hum'), cwd = join(home, 'inbox');
  const env = {HOME:home, PATH:'/no/tools'};
  execFileSync(cli, ['new', '--triage', cwd], {env});
  const guard = join(cwd, 'host/preview.sh');
  rmSync(guard);
  const outside = join(home, 'unrelated');
  writeFileSync(outside, 'leave this alone');
  const run = () => execFileSync(cli, ['upgrade', '--apply', '--json'], {cwd, env, encoding:'utf8', stdio:'pipe'});
  assert.throws(run, err => JSON.parse(err.stdout).conflicts.includes('host/preview.sh'));
  symlinkSync(outside, guard);
  assert.throws(run, err => JSON.parse(err.stdout).conflicts.includes('host/preview.sh'));
  assert.equal(readlinkSync(guard), outside);
  symlinkSync(outside, join(cwd, '.hum-upgrade'));
  assert.throws(run, err => err.status === 2 && JSON.parse(err.stdout).code === 'busy');
  assert.equal(readFileSync(outside, 'utf8'), 'leave this alone');
});

test('the CLI creates an independent starter relative to the caller', async t => {
  const cwd = workspace(t);
  execFileSync(fileURLToPath(new URL('../hum', import.meta.url)), ['new', '--hosted', 'first project'], { cwd });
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
  install(home);
  const project = join(home, 'board');
  execFileSync(join(home, '.local/bin/hum'), ['new', '--hosted', '--server', project]);
  const css = join(project, 'app/app.css');
  writeFileSync(css, 'body { color: navy; }');
  assert.equal(readFileSync(join(project, 'app/src/app.css'), 'utf8'), 'body { color: navy; }');
});

test('the installed API starter includes its library and only opts into CI on request', t => {
  const home = workspace(t);
  install(home);
  const cli = join(home, '.local/bin/hum');
  const project = join(home, 'api');
  execFileSync(cli, ['new', '--hosted', '--api', '--ci', project]);
  for (const file of ['lib/hum_records/BUILD.bazel', 'lib/hum_records/src/lib.rt', 'tests/records.test.mjs', '.github/workflows/hum.yml']) {
    assert.ok(lstatSync(join(project, file)).isFile());
  }
  const occupied = join(home, 'bad-options');
  assert.throws(() => execFileSync(cli, ['new', '--hosted', '--api', '--sql', occupied], {stdio: 'pipe'}), {status: 1});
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
  execFileSync(hum, ['new', '--hosted', '--sql', 'shift'], {cwd});
  const project = join(cwd, 'shift');
  assert.throws(() => execFileSync('./hum', ['add', 'pg@latest'], {cwd: project, stdio: 'pipe'}), {status: 2});
  assert.throws(() => lstatSync(join(project, 'host/package.json')), {code: 'ENOENT'});
  assert.throws(() => execFileSync(hum, ['new', '--hosted', '--sql', '--server', 'another'], {cwd, stdio: 'pipe'}), {status: 1});
  assert.throws(() => lstatSync(join(cwd, 'another')), {code: 'ENOENT'});
});

test('a symlinked checkout runs the generator instead of silently exiting', t => {
  const cwd = workspace(t);
  const checkout = join(cwd, 'Hum checkout');
  symlinkSync(fileURLToPath(new URL('../', import.meta.url)), checkout, 'dir');
  execFileSync(join(checkout, 'hum'), ['new', '--hosted', 'score'], { cwd });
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
  for (const file of ['native.files','hosted.files','preview.files','starters.json']) copyFileSync(join(root, 'host', file), join(host, file));
  writeFileSync(join(cwd, '.bazelrc'), '');
  const template = await import(pathToFileURL(script).href);
  const destination = join(cwd, 'project');
  assert.throws(() => template.createProject(destination));
  assert.throws(() => lstatSync(destination), { code: 'ENOENT' });
});
