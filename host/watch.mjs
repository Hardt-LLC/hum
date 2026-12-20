import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Poll only the build inputs, not the checkout. Watching individual inodes misses
// atomic editor saves; polling also works on Docker/shared filesystems and after a
// missing package or directory is created. Never read or hash asset contents.
function snapshot(pkg) {
  const entries = [];
  let site = false, css = false;
  const stylesheet = join(pkg, 'app.css');
  const options = {bigint: true, throwIfNoEntry: false};
  function file(path, linked = false) {
    // Replacing a broken include with a link to the original file is a save too.
    if (linked) {
      const link = lstatSync(path, options);
      if (link) entries.push(`${path}\0link:${link.ino}:${link.ctimeNs}`);
    }
    const stat = statSync(path, options);
    if (!stat?.isFile()) return '';
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    entries.push(`${path}\0${stamp}`);
    if (path === stylesheet) css = true;
    if (pkg === 'site' && path === 'site/build.mjs') site = true;
    return stamp;
  }
  function tree(dir) {
    let children;
    try { children = readdirSync(dir, {withFileTypes: true}); }
    catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return; throw err; }
    for (const child of children) {
      if (child.name === '.hum' || child.name === '.git' || child.name === 'node_modules') continue;
      const path = join(dir, child.name);
      if (child.isDirectory()) tree(path);
      else file(path, child.isSymbolicLink()); // Follow file links, never directory links.
    }
  }
  if (pkg !== 'lib' && !pkg.startsWith('lib/')) tree(pkg);
  tree('lib');
  for (const path of ['.bazelrc', '.bazelversion', 'MODULE.bazel', 'BUILD', 'BUILD.bazel']) file(path);
  const cli = file('hum');
  return {version: entries.sort().join('\0'), site, options: `${cli}/${site}/${css}`};
}

async function nextSave(pkg, built, signal) {
  let previous;
  for (;;) {
    await delay(250, undefined, {signal});
    const next = snapshot(pkg);
    if (next.version !== built && next.version === previous) return next;
    previous = next.version;
  }
}

// ./hum is a POSIX shell script: a build owns a shell, Docker CLI and tar
// pipeline. Signalling just the shell would leave its children running.
function launch(args, signal, dir) {
  const child = spawn('./hum', args, {
    stdio: 'inherit', detached: true, env: {...process.env, HUM_WATCH_DIR: dir},
  });
  let deadline, forced = false;
  function killGroup(name) {
    if (!child.pid) return false;
    try { return process.kill(-child.pid, name); }
    catch (err) { if (err.code === 'ESRCH') return false; throw err; }
  }
  function armDeadline() {
    deadline ??= setTimeout(() => { forced = true; killGroup('SIGKILL'); }, 20_000).unref();
  }
  function stop() {
    if (deadline) return;
    if (args[0] === 'serve') child.kill('SIGTERM'); // Give the HTTP server its normal drain window.
    else killGroup('SIGTERM');
    armDeadline();
  }
  signal.addEventListener('abort', stop, {once: true});
  const done = once(child, 'close').then(([code, name]) => code ?? 128 + constants.signals[name]).finally(async () => {
    signal.removeEventListener('abort', stop);
    // A shell can exit before its Docker CLI forwards TERM to the container.
    if (!forced && killGroup('SIGTERM')) {
      armDeadline();
      while (!forced && killGroup(0)) await delay(50);
    }
    clearTimeout(deadline);
    if (args[0] === 'build') {
      const cid = join(dir, 'build.cid');
      // Killing a Docker client does not stop a daemon-owned container.
      if (deadline && existsSync(cid)) {
        const id = readFileSync(cid, 'utf8').trim();
        if (/^[0-9a-f]{64}$/.test(id)) {
          const result = spawnSync('docker', ['rm', '-f', id], {encoding: 'utf8', timeout: 5000});
          if (result.status !== 0 && !result.stderr?.includes('No such container')) {
            console.error(`Could not confirm shutdown of build container ${id}.`);
          }
        }
      }
      rmSync(cid, {force: true});
    }
  });
  return {done, stop, dir};
}

async function watch(pkg, port) {
  const controller = new AbortController();
  const {signal} = controller;
  let server, options, exitCode = 0;
  function quit(code, message) {
    if (signal.aborted) return;
    if (message) console.error(message);
    exitCode = code;
    controller.abort();
  }
  mkdirSync('.hum', {recursive: true});
  const staging = mkdtempSync('.hum/watch-');
  const hangup = () => quit(129);
  const interrupt = () => quit(130);
  const terminate = () => quit(143);
  process.on('SIGHUP', hangup);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    let inputs = snapshot(pkg);
    while (!signal.aborted) {
      let built = inputs.version;
      console.error(`Checking ${pkg}…`);
      // A replacement gets its own assets. A bad guide or stylesheet must not
      // overwrite files still being served by the last successful build.
      const restart = !server || server.http || inputs.site || inputs.options !== options;
      const dir = restart ? mkdtempSync(join(staging, 'assets-')) : server.dir;
      const status = await launch(['build', pkg], signal, dir).done;
      if (signal.aborted) break;
      if (status !== 0) {
        if (restart) rmSync(dir, {recursive: true, force: true});
        console.error(`Build failed (${status}). Waiting for a save.`);
      } else {
        // Live documents start a process on each page open. A router keeps one
        // shared process, so switching into or out of that mode needs a restart.
        const http = !inputs.site && readFileSync(join(dir, 'mode'), 'utf8') === 'http';
        if (server && (restart || http)) {
          const old = server;
          server = undefined;
          old.stop();
          await old.done;
          if (old.dir !== dir) rmSync(old.dir, {recursive: true, force: true});
        }
        if (signal.aborted) break;
        if (!server) {
          // The CLI selects CSS and site mode when serve starts, not when the
          // build started. Recheck a changed configuration even if it reverts.
          options = snapshot(pkg).options;
          if (options !== inputs.options) built = undefined;
          const child = launch(port === undefined ? ['serve', pkg] : ['serve', pkg, port], signal, dir);
          child.http = http;
          server = child;
          child.done.then(code => {
            if (server === child) quit(code || 1, `Server exited (${code}). Stopping watch.`);
          }, err => quit(1, err.message));
        }
        console.error(`Checked ${pkg}. ${http ? 'Starting a new HTTP application.' : 'Refresh to open a new session.'}`);
      }
      // Compare against the inputs from BEFORE the build, including failed ones.
      // A save while the compiler ran needs another check, not another user edit.
      inputs = await nextSave(pkg, built, signal);
    }
  } catch (err) {
    if (!(signal.aborted && err.name === 'AbortError')) throw err;
  } finally {
    controller.abort();
    try { await server?.done; }
    finally {
      process.off('SIGHUP', hangup);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      rmSync(staging, {recursive: true, force: true});
    }
  }
  return exitCode;
}

// The root CLI validates the package and changes to the project root before exec.
try { process.exitCode = await watch(process.argv[2], process.argv[3]); }
catch (err) { console.error(err.message); process.exitCode = 1; }
