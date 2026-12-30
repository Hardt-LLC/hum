import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const watch = fileURLToPath(new URL('../host/watch.mjs', import.meta.url));

// Replace the external toolchain at its process boundary. A build captures its input
// and waits for a verdict from the test, so edits can land inside it without sleeps.
const commands = `const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const [command, pkg, port] = process.argv.slice(2);
const emit = (type, data) => console.log(JSON.stringify({type, pid: process.pid, ...data}));
const dir = process.env.HUM_WATCH_DIR;
const checked = '.hum/bin/' + pkg + '/' + pkg.split('/').pop();
if (command === 'build') {
  const source = readFileSync(pkg + '/src/main.rt', 'utf8');
  const version = source.includes('include_str!("app.css")') ? readFileSync(pkg + '/app.css', 'utf8') : source;
  emit('build', {version});
  process.stdin.once('data', verdict => {
    if (verdict.toString() === '+') {
      writeFileSync(dir + '/app', version);
      writeFileSync(dir + '/rattle-licenses.tar.gz', 'notices: ' + version);
      writeFileSync(dir + '/mode', version.startsWith('http') ? 'http' : 'live');
    } else console.error('error: this value may have been moved\\n  --> /workspace/' + pkg + '/src/main.rt:7:3');
    process.exit(verdict.toString() === '+' ? 0 : 1);
  });
} else if (command === 'serve') {
  if (existsSync('refuse-port')) process.exit(23);
  const css = existsSync(dir + '/app.css');
  const server = createServer((req, res) => res.end(JSON.stringify({
    pid: process.pid, css: css ? readFileSync(dir + '/app.css', 'utf8') : null, version: readFileSync(checked, 'utf8'),
    script: process.env.HUM_PAGE_SCRIPT ? readFileSync(process.env.HUM_PAGE_SCRIPT, 'utf8') : undefined,
  })));
  if (existsSync('pause-drain')) process.once('SIGTERM', () => {
    process.once('SIGUSR1', () => process.exit(0));
    emit('draining', {});
  });
  server.listen(Number(port), '127.0.0.1', () => emit('serve', {port: server.address().port}));
} else process.exit(2);
`;

function project(t, pkg = 'app') {
  const root = mkdtempSync(join(tmpdir(), 'hum-watch-'));
  let stop;
  t.after(async () => {
    try { await stop?.(); }
    finally { rmSync(root, {recursive: true, force: true}); }
  });
  mkdirSync(join(root, pkg, 'src'), {recursive: true});
  mkdirSync(join(root, 'lib/hum'), {recursive: true});
  writeFileSync(join(root, 'commands.cjs'), commands);
  // As in ./hum, serve replaces the shell but a build has child processes.
  writeFileSync(join(root, 'hum'), `#!/bin/sh
if [ "$1" = serve ]; then exec node commands.cjs "$@"; fi
trap 'wait; exit 143' TERM
node commands.cjs "$@"
exit $?
`, {mode: 0o755});
  const save = (file, content) => writeFileSync(join(root, file), content);
  const source = version => save(`${pkg}/src/main.rt`, version);
  source('first');
  function start(options, native = false) {
    const args = native ? [join(watch, '../native.sh'), 'watch', pkg, '0'] : [watch, pkg, '0'];
    const child = spawn(native ? 'bash' : process.execPath, args, {cwd: root, stdio: 'pipe', env: {...process.env, ...options}});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    const closed = once(child, 'close');
    const diagnostics = createInterface({input: child.stderr})[Symbol.asyncIterator]();
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    stop = async () => { child.stdin.end(); child.kill('SIGTERM'); await closed; };
    async function next(type) {
      const {value, done} = await lines.next();
      assert.ok(!done, `Watch exited before ${type}: ${errors}`);
      const event = JSON.parse(value);
      assert.equal(event.type, type);
      return event;
    }
    async function message(pattern) {
      for (;;) {
        const {value, done} = await diagnostics.next();
        assert.ok(!done, `Watch exited before ${pattern}: ${errors}`);
        if (pattern.test(value)) return value;
      }
    }
    return {next, message, verdict: value => child.stdin.write(value), stop: signal => child.kill(signal), closed};
  }
  return {root, save, source, start};
}

function nativeProject(t) {
  const app = project(t);
  for (const file of ['.bazelrc','.bazelversion','MODULE.bazel']) app.save(file, '');
  app.save('hum', `#!/bin/sh
if [ "$1" = native ]; then exec node commands.cjs serve "$2" "$3"; fi
trap 'wait; exit 143' TERM
node commands.cjs build "$2"
`);
  return app;
}

test('native watch rejects reverted builds, follows linked styles and cancels a build on shutdown', {timeout:12_000}, async t => {
  const {root, save, source, start} = nativeProject(t);
  source('include_str!("app.css")');
  save('app/light.css', 'light'); save('app/dark.css', 'dark');
  symlinkSync('light.css', join(root,'app/app.css'));
  const loop = start({}, true);
  assert.equal((await loop.next('build')).version, 'light');
  source('transient'); source('include_str!("app.css")');
  loop.verdict('+');
  assert.equal((await loop.next('build')).version, 'light');
  assert.equal(existsSync(join(root,'.hum/bin/app/app')), false);
  loop.verdict('+');
  const server = await loop.next('serve');
  symlinkSync('dark.css', join(root,'replacement'));
  renameSync(join(root,'replacement'), join(root,'app/app.css'));
  const building = await loop.next('build');
  assert.equal(building.version, 'dark');
  assert.equal((await refresh(server)).version, 'light');
  loop.stop('SIGTERM');
  assert.deepEqual(await loop.closed, [143,null]);
  gone(building.pid); gone(server.pid);
});

const refresh = async server => (await fetch(`http://127.0.0.1:${server.port}/`)).json();
const gone = pid => assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});

test('saves during a failed first build recover, and later failures preserve the checked server', {timeout: 12_000}, async t => {
  const {source, start} = project(t);
  const loop = start();
  await loop.next('build');
  source('intermediate');
  source('fixed');
  loop.verdict('-');
  await loop.message(/Hum hint: app\/src\/main\.rt:7:3:.*borrow/i);
  await loop.message(/no app is serving/i);
  assert.equal((await loop.next('build')).version, 'fixed');
  loop.verdict('+');
  const server = await loop.next('serve');
  await loop.message(/recovered/i);

  source('invalid');
  await loop.next('build');
  loop.verdict('-');
  await loop.message(/still serving the last checked app/i);
  source('recovered');
  assert.equal((await loop.next('build')).version, 'recovered');
  assert.deepEqual(await refresh(server), {pid: server.pid, css: null, version: 'fixed'});
  loop.verdict('+');
  await loop.message(/recovered/i);
  source('pending');
  const build = await loop.next('build');
  assert.equal(build.version, 'pending');
  assert.deepEqual(await refresh(server), {pid: server.pid, css: null, version: 'recovered'});

  loop.stop('SIGINT');
  assert.deepEqual(await loop.closed, [130, null]);
  gone(server.pid);
  gone(build.pid);
});

test('a stylesheet cannot mask a failed build; explicitly resaving identical source retries it', {timeout: 8000}, async t => {
  const {root, save, start} = project(t);
  const loop = start();
  await loop.next('build'); loop.verdict('-');
  await loop.message(/no app is serving/i);
  save('app/app.css', 'body {}');
  await loop.message(/stylesheet.*not applied/i);
  assert.equal(existsSync(join(root, '.hum/bin/app/app')), false);
  save('replacement', 'first');
  renameSync(join(root, 'replacement'), join(root, 'app/src/main.rt'));
  assert.equal((await loop.next('build')).version, 'first');
  loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).css, 'body {}');
  await loop.message(/recovered/i);
});

test('saving a local library rebuilds the app and a terminal hangup reaps both children', {timeout: 6000}, async t => {
  const {root, save, start} = project(t);
  mkdirSync(join(root, 'lib/model/src'), {recursive: true});
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const server = await loop.next('serve');
  save('lib/model/src/lib.rt', 'updated');
  const build = await loop.next('build');
  loop.stop('SIGHUP');
  assert.deepEqual(await loop.closed, [129, null]);
  gone(server.pid);
  gone(build.pid);
});

test('same-size in-place saves with a restored mtime reach the checked application', {timeout: 6000}, async t => {
  const {root, start} = project(t);
  const file = join(root, 'app/src/main.rt');
  const timestamp = new Date('2020-01-01T00:00:00Z');
  utimesSync(file, timestamp, timestamp);
  const loop = start();
  await loop.next('build'); loop.verdict('+');
  const server = await loop.next('serve');
  await loop.message(/Checked app\./);
  const latencies = [];
  let previous = 'first';
  async function save(version, restoreDuringBuild = false) {
    const started = performance.now();
    writeFileSync(file, version, {flag:'r+'});
    if (!restoreDuringBuild) utimesSync(file, timestamp, timestamp);
    assert.equal((await loop.next('build')).version, version);
    latencies.push(Math.round(performance.now() - started));
    if (restoreDuringBuild) utimesSync(file, timestamp, timestamp);
    loop.verdict('+');

    // Even back-to-back writes and utimes can straddle a build. A discarded
    // candidate never emits "Checked": its replacement needs its own verdict.
    const result = await loop.message(/Checked app\.|Inputs changed during the check/);
    const discarded = result.startsWith('Inputs changed');
    if (restoreDuringBuild) assert.ok(discarded);
    if (discarded) {
      assert.equal((await loop.next('build')).version, version);
      assert.equal((await refresh(server)).version, previous);
      loop.verdict('+');
      await loop.message(/Checked app\./);
    }
    assert.equal((await refresh(server)).version, version);
    previous = version;
  }
  await save('split', true);
  for (const version of ['other', 'third', 'final']) await save(version);
  t.diagnostic(`Save to build subprocess, ms: ${latencies.join(', ')}`);
});

test('removing an empty untracked package directory retries a failed build', {timeout: 6000}, async t => {
  const {root, start} = project(t);
  const stray = join(root, 'hum_packages', 'sample', 'src', 'node_modules');
  mkdirSync(stray, {recursive:true});
  const loop = start();
  await loop.next('build');
  loop.verdict('-');
  await loop.message(/no app is serving/i);
  rmSync(stray, {recursive:true});
  await loop.next('build');
  loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).version, 'first');
});

test('watch rejects credential aliases before staging a stylesheet or script and recovers on save', {timeout: 9000}, async t => {
  const {root, save, source, start} = project(t);
  const identity = join(root, 'identity.json'), css = join(root, 'app/app.css'), script = join(root, 'app/app.js');
  source('http'); save('identity.json', 'private'); save('app/app.css', 'public'); save('app/app.js', 'original');
  const loop = start({HUM_IDENTITY:identity, HUM_PAGE_SCRIPT:script});
  await loop.next('build'); loop.verdict('+');
  const server = await loop.next('serve');
  rmSync(css); symlinkSync(identity, css);
  await loop.message(/credential/i);
  assert.equal((await refresh(server)).css, 'public');
  rmSync(css); save('app/app.css', 'updated');
  await loop.message(/Updated app.css/);
  rmSync(script); linkSync(identity, script);
  await loop.message(/credential/i);
  assert.equal((await refresh(server)).script, 'original');
  rmSync(script); save('app/app.js', 'corrected');
  await loop.next('build'); loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).script, 'corrected');
});

test('removing the page module leaves its last checked bytes live and restoring it recovers', {timeout: 8000}, async t => {
  const {root, save, source, start} = project(t);
  const file = join(root, 'app/app.js');
  source('http'); save('app/app.js', 'original');
  const loop = start({HUM_PAGE_SCRIPT:file});
  await loop.next('build'); loop.verdict('+');
  const server = await loop.next('serve');
  rmSync(file);
  await loop.message(/page module/i);
  assert.equal((await refresh(server)).script, 'original');
  save('app/app.js', 'updated');
  await loop.next('build'); loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).script, 'updated');
});

test('stylesheet-only saves need no compiler; byte-identical source saves do not invalidate the app', {timeout: 12_000}, async t => {
  const {root, save, start} = project(t);
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const plain = await loop.next('serve');
  save('replacement', 'first');
  renameSync(join(root, 'replacement'), join(root, 'app/src/main.rt'));
  save('app/app.css', 'body { color: navy }');
  const styled = await loop.next('serve');
  gone(plain.pid);
  assert.equal((await refresh(styled)).css, 'body { color: navy }');
  await loop.message(/updated app\.css/i);

  save('app/app.css', 'body { color: black }');
  await loop.message(/updated app\.css/i);
  assert.deepEqual(await refresh(styled), {pid: styled.pid, css: 'body { color: black }', version: 'first'});
  rmSync(join(root, 'app/app.css'));
  assert.equal((await refresh(await loop.next('serve'))).css, null);
  gone(styled.pid);
});

test('a stylesheet added during the first build can be removed again after serve starts', {timeout: 12_000}, async t => {
  const {root, save, start} = project(t);
  const loop = start();
  await loop.next('build');
  save('app/app.css', 'body {}');
  loop.verdict('+');
  const server = await loop.next('serve');
  assert.equal((await refresh(server)).css, 'body {}');
  rmSync(join(root, 'app/app.css'));
  assert.equal((await refresh(await loop.next('serve'))).css, null);
});

test('successful but obsolete candidates never reach either a new server or the running app', {timeout: 12_000}, async t => {
  const {root, source, start} = project(t);
  const binary = join(root, '.hum/bin/app/app');
  const notices = join(root, '.hum/bin/rattle-licenses.tar.gz');
  const loop = start();
  await loop.next('build');
  source('intermediate');
  source('first'); // Same bytes as the start, but the compiler may have seen either save.
  loop.verdict('+');
  assert.equal((await loop.next('build')).version, 'first');
  assert.equal(existsSync(binary), false);
  assert.equal(existsSync(notices), false);
  loop.verdict('+');
  const server = await loop.next('serve');
  source('http-obsolete');
  await loop.next('build');
  source('not valid');
  loop.verdict('+');
  assert.equal((await loop.next('build')).version, 'not valid');
  loop.verdict('-');
  await loop.message(/still serving the last checked app/i);
  assert.equal((await refresh(server)).version, 'first');
  assert.equal(readFileSync(binary, 'utf8'), 'first');
  assert.equal(readFileSync(notices, 'utf8'), 'notices: first');
});

for (const native of [false, true]) test(`a save during ${native ? 'native' : 'hosted'} HTTP drain restores the checked router instead of publishing the superseded one`, {timeout: 8000}, async t => {
  const {root, save, source, start} = native ? nativeProject(t) : project(t);
  source('http first');
  save('pause-drain', '');
  const loop = start({}, native);
  await loop.next('build');
  loop.verdict('+');
  const old = await loop.next('serve');
  source('http intermediate');
  await loop.next('build');
  loop.verdict('+');
  assert.equal((await loop.next('draining')).pid, old.pid);
  source('broken');
  rmSync(join(root, 'pause-drain'));
  process.kill(old.pid, 'SIGUSR1');
  const restored = await loop.next('serve');
  assert.equal((await refresh(restored)).version, 'http first');
  assert.equal((await loop.next('build')).version, 'broken');
  loop.verdict('-');
  await loop.message(native ? /Native check failed/ : /still serving the last checked app/i);
  assert.equal((await refresh(restored)).version, 'http first');
  assert.equal(readFileSync(join(root, '.hum/bin/rattle-licenses.tar.gz'), 'utf8'), 'notices: http first');
});

test('embedding app.css keeps the served style and the binary on the same successful check', {timeout: 8000}, async t => {
  const {save, source, start} = project(t);
  source('include_str!("app.css")');
  save('app/app.css', 'body {}');
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const server = await loop.next('serve');
  save('app/app.css', 'main { color: red }');
  await loop.next('build');
  loop.verdict('-');
  await loop.message(/still serving the last checked app/i);
  assert.deepEqual(await refresh(server), {pid: server.pid, css: 'body {}', version: 'body {}'});
  save('app/app.css', 'main { color: navy }');
  await loop.next('build');
  loop.verdict('+');
  await loop.message(/recovered/i);
  assert.deepEqual(await refresh(server), {pid: server.pid, css: 'main { color: navy }', version: 'main { color: navy }'});
});

test('an external stylesheet link leaves the served stylesheet untouched', {timeout: 8000}, async t => {
  const {root, save, start} = project(t);
  save('app/app.css', 'body {}');
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const server = await loop.next('serve');
  const outside = mkdtempSync(join(tmpdir(), 'hum-outside-'));
  t.after(() => rmSync(outside, {recursive: true, force: true}));
  writeFileSync(join(outside, 'private'), 'must not be served');
  symlinkSync(join(outside, 'private'), join(root, 'link'));
  renameSync(join(root, 'link'), join(root, 'app/app.css'));
  await loop.message(/app\.css.*workspace/i);
  assert.equal((await refresh(server)).css, 'body {}');

  symlinkSync('app.css', join(root, 'link'));
  renameSync(join(root, 'link'), join(root, 'app/app.css'));
  await loop.message(/app\.css.*ELOOP/);
  assert.equal((await refresh(server)).css, 'body {}');
  save('replacement', 'main {}');
  renameSync(join(root, 'replacement'), join(root, 'app/app.css'));
  await loop.message(/recovered/i);
  assert.equal((await refresh(server)).css, 'main {}');
});

test('site watches its linked source and keeps the old manifest until a successful check', {timeout: 12_000}, async t => {
  const {root, save, start} = project(t, 'site');
  save('site/build.mjs', '');
  mkdirSync(join(root, 'site/src/book'));
  mkdirSync(join(root, 'site/assets'));
  mkdirSync(join(root, 'examples/counter/src'), {recursive: true});
  save('examples/counter/src/main.rt', 'before');
  symlinkSync('../../examples/counter/src/main.rt', join(root, 'site/src/counter.txt'));
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const first = await loop.next('serve');
  save('examples/counter/src/main.rt', 'after');
  await loop.next('build');
  loop.verdict('-');
  save('site/src/book/chapter.md', 'A new chapter');
  await loop.next('build');
  assert.equal((await refresh(first)).pid, first.pid);
  loop.verdict('+');
  const replacement = await loop.next('serve');
  assert.notEqual(replacement.pid, first.pid);
  gone(first.pid);

  save('site/assets/site.css', 'body {}');
  await loop.next('build');
  loop.verdict('+');
  await loop.next('serve');
  gone(replacement.pid);
});

test('switching to a shared router, editing it and switching back replace the process only on success', {timeout: 12_000}, async t => {
  const {source, start} = project(t);
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  let previous = await loop.next('serve');
  for (const version of ['http', 'http2', 'live']) {
    source(version);
    await loop.next('build');
    if (version === 'http2') {
      loop.verdict('-');
      source('http2 fixed');
      await loop.next('build');
      assert.equal((await refresh(previous)).version, 'http');
    }
    loop.verdict('+');
    const next = await loop.next('serve');
    gone(previous.pid);
    assert.equal((await refresh(next)).version, version === 'http2' ? 'http2 fixed' : version);
    previous = next;
  }
});

test('a server that cannot start terminates watch with its exit status', {timeout: 5000}, async t => {
  const {save, start} = project(t);
  save('refuse-port', '');
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  assert.deepEqual(await loop.closed, [23, null]);
});
