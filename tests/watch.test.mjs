import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const watch = fileURLToPath(new URL('../host/watch.mjs', import.meta.url));

// Replace the external toolchain at its process boundary. A build captures its input
// and waits for a verdict from the test, so edits can land inside it without sleeps.
const commands = `const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const [command, pkg, port] = process.argv.slice(2);
const emit = (type, data) => console.log(JSON.stringify({type, pid: process.pid, ...data}));
if (command === 'build') {
  const version = readFileSync(pkg + '/src/main.rt', 'utf8');
  emit('build', {version});
  process.stdin.once('data', verdict => {
    if (verdict.toString() === '+') {
      mkdirSync('.hum', {recursive: true});
      writeFileSync('.hum/checked', version);
      writeFileSync(process.env.HUM_WATCH_DIR + '/mode', version.startsWith('http') ? 'http' : 'live');
    }
    process.exit(verdict.toString() === '+' ? 0 : 1);
  });
} else if (command === 'serve') {
  if (existsSync('refuse-port')) process.exit(23);
  const css = existsSync(pkg + '/app.css');
  const server = createServer((req, res) => res.end(JSON.stringify({
    pid: process.pid, css, version: readFileSync('.hum/checked', 'utf8'),
  })));
  server.listen(Number(port), '127.0.0.1', () => emit('serve', {port: server.address().port}));
} else process.exit(2);
`;

function project(t, pkg = 'app') {
  const root = mkdtempSync(join(tmpdir(), 'hum-watch-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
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
  function start() {
    const child = spawn(process.execPath, [watch, pkg, '0'], {cwd: root, stdio: 'pipe'});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    const closed = once(child, 'close');
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    t.after(async () => { child.kill('SIGTERM'); await closed; });
    async function next(type) {
      const {value, done} = await lines.next();
      assert.ok(!done, `Watch exited before ${type}: ${errors}`);
      const event = JSON.parse(value);
      assert.equal(event.type, type);
      return event;
    }
    return {next, verdict: value => child.stdin.write(value), stop: signal => child.kill(signal), closed};
  }
  return {root, save, source, start};
}

const refresh = async server => (await fetch(`http://127.0.0.1:${server.port}/`)).json();
const gone = pid => assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});

test('saves during a failed first build recover, and later failures preserve the checked server', {timeout: 12_000}, async t => {
  const {source, start} = project(t);
  const loop = start();
  await loop.next('build');
  source('intermediate');
  source('fixed');
  loop.verdict('-');
  assert.equal((await loop.next('build')).version, 'fixed');
  loop.verdict('+');
  const server = await loop.next('serve');

  source('invalid');
  await loop.next('build');
  loop.verdict('-');
  source('recovered');
  assert.equal((await loop.next('build')).version, 'recovered');
  assert.deepEqual(await refresh(server), {pid: server.pid, css: false, version: 'fixed'});
  loop.verdict('+');
  source('pending');
  const build = await loop.next('build');
  assert.equal(build.version, 'pending');
  assert.deepEqual(await refresh(server), {pid: server.pid, css: false, version: 'recovered'});

  loop.stop('SIGINT');
  assert.deepEqual(await loop.closed, [130, null]);
  gone(server.pid);
  gone(build.pid);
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

test('adding or removing the CLI stylesheet restarts the server but editing its contents does not', {timeout: 12_000}, async t => {
  const {root, save, start} = project(t);
  const loop = start();
  await loop.next('build');
  loop.verdict('+');
  const plain = await loop.next('serve');
  save('app/app.css', 'body { color: navy }');
  await loop.next('build');
  loop.verdict('+');
  const styled = await loop.next('serve');
  gone(plain.pid);
  assert.equal((await refresh(styled)).css, true);

  save('app/app.css', 'body { color: black }');
  await loop.next('build');
  loop.verdict('+');
  rmSync(join(root, 'app/app.css'));
  await loop.next('build');
  assert.equal((await refresh(styled)).pid, styled.pid);
  loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).css, false);
  gone(styled.pid);
});

test('a stylesheet added during the first build can be removed again after serve starts', {timeout: 12_000}, async t => {
  const {root, save, start} = project(t);
  const loop = start();
  await loop.next('build');
  save('app/app.css', 'body {}');
  loop.verdict('+');
  const server = await loop.next('serve');
  rmSync(join(root, 'app/app.css'));
  assert.equal((await refresh(server)).css, true);
  await loop.next('build');
  loop.verdict('+');
  assert.equal((await refresh(await loop.next('serve'))).css, false);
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
