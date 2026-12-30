import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, watch as watchPath, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { diagnose } from './diagnostics.mjs';
import { assetGuard, readAssetSync } from './files.mjs';

const workspaceFiles = ['.bazelrc', '.bazelversion', 'MODULE.bazel', 'BUILD', 'BUILD.bazel'];

// Notifications are a wakeup, never a verdict. Coalesce a burst into
// one pending bit and retain a periodic scan for mount, link and rename cases
// in which the OS never reports an event. No recursive watch of ignored trees.
function saveEvents(pkg, signal) {
  // macOS directory streams can miss saves and block shutdown in a sandbox.
  // File watches use kqueue instead. Bound descriptors; new files, links and
  // overflow still participate in the same periodic scan and publication checks.
  const byFile = process.platform === 'darwin';
  const roots = byFile ? null : new Set([...workspaceFiles, 'hum', 'hum_packages', 'hum-packages.lock', 'lib', pkg.split(sep)[0]]);
  const handles = new Map();
  let epoch = 0, pending = false, disabled = false, wake;
  function notify() { pending = true; wake?.(); }
  function close() {
    for (const {handle} of handles.values()) handle.close();
    handles.clear();
  }
  function disable(error) {
    if (disabled || signal.aborted) return;
    disabled = true;
    console.error(`Watch notifications unavailable (${error.code ?? 'filesystem error'}); polling for saves.`);
    close(); notify();
  }
  signal.addEventListener('abort', () => { close(); notify(); }, {once:true});
  function subscribe(path, item) {
    if (disabled) return;
    const entry = handles.get(path);
    if (entry) {
      if (entry.item === item) { entry.epoch = epoch; return; }
      // A replacement can have identical bytes but a different watched inode.
      entry.handle.close();
      handles.delete(path);
    }
    if (byFile && handles.size >= 128) return;
    try {
      const handle = watchPath(path, byFile ? notify : (event, name) => {
        if (path === '.' && name && !roots.has(name)) return;
        if (name && event === 'rename') {
          const child = join(path, name);
          if (handles.has(child)) for (const [key, entry] of handles) {
            if (key === child || key.startsWith(child + sep)) { entry.handle.close(); handles.delete(key); }
          }
        }
        notify();
      });
      handle.on('error', disable);
      handles.set(path, {handle, epoch, item});
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') disable(error);
    }
  }
  return {
    directory: byFile ? undefined : subscribe,
    file: byFile ? subscribe : undefined,
    finishScan() {
      for (const [path, entry] of handles) if (entry.epoch !== epoch) { entry.handle.close(); handles.delete(path); }
      epoch++;
      pending = false;
    },
    async wait() {
      signal.throwIfAborted();
      if (!pending) await new Promise(resolve => {
        const timer = setTimeout(resolve, disabled ? 250 : 1000);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
      signal.throwIfAborted();
    },
  };
}

// Always sample paths, not just notified inodes. Cache content by stat identity.
function observe(pkg, events) {
  const stylesheet = join(pkg, 'app.css');
  const pageScript = process.env.HUM_PAGE_SCRIPT;
  const guard = assetGuard({keys:process.env.HUM_KEYS, identity:process.env.HUM_IDENTITY,
    accounts:process.env.HUM_ACCOUNTS, s3:process.env.HUM_S3});
  const modulePath = pageScript && isAbsolute(pageScript) ? relative('.', pageScript) : undefined;
  const workspace = realpathSync('.') + sep;
  const options = {bigint: true, throwIfNoEntry: false};
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let cache = new Map();
  const records = [];
  let build = '', revision = '';

  function fingerprint(path, linked) {
    const link = linked ? lstatSync(path, options) : undefined;
    if (path === modulePath && !link?.isFile()) return;
    const stat = linked && !link?.isSymbolicLink() ? link : statSync(path, options);
    if (!stat?.isFile() && !link?.isSymbolicLink()) return;
    const stamp = `${stat?.dev}:${stat?.ino}:${stat?.size}:${stat?.mtimeNs}:${stat?.ctimeNs}/${link?.ino}:${link?.ctimeNs}`;
    const hit = cache.get(path);
    if (hit?.stamp === stamp) return hit;
    let target = '';
    if (link?.isSymbolicLink()) {
      try { target = readlinkSync(path); }
      catch (err) { if (err.code === 'EINVAL') return; throw err; } // Replaced with a regular file.
    }
    if (!stat?.isFile()) return {stamp, id: `link:${target}`};
    const resolved = realpathSync(path);
    // Only an explicitly configured page module may live outside the project.
    if (path !== modulePath && !resolved.startsWith(workspace)) return {stamp, id: `outside:${stamp}`, unavailable: true};
    const hash = createHash('sha256');
    let bytes, embeds = false;
    if (path === stylesheet || path === modulePath || path.endsWith('.rt')) {
      const contents = path === stylesheet || path === modulePath ? readAssetSync(resolved, guard) : readFileSync(resolved);
      hash.update(contents);
      if (path === stylesheet || path === modulePath) bytes = contents;
      if (path.endsWith('.rt')) embeds = contents.includes('include_str') || contents.includes('include_bytes');
    } else {
      // Included data and site assets need not fit into memory.
      const fd = openSync(resolved, 'r');
      try {
        let length;
        while ((length = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length));
      } finally { closeSync(fd); }
    }
    return {stamp, id: `${target}\0${stat.mode & 0o111n}:${hash.digest('hex')}`, embeds, bytes};
  }

  return function snapshot() {
    const seen = new Map();
    let css, problem, embeds = false, site = false;
    let count = 0, buildChanged = false, revisionChanged = false;
    // Unchanged scans need neither per-path concatenation nor sorting. A
    // different readdir order is harmless: rebuild canonical keys on a miss.
    function record(path, item) {
      const old = records[count++];
      if (old?.path === path && old.item === item) return;
      buildChanged ||= old?.path !== path || old.item.id !== item.id;
      revisionChanged ||= old?.path !== path || old.item.stamp !== item.stamp;
      records[count - 1] = {path, item};
    }
    function inaccessible(err, path) {
      if (err.status === 503) {
        problem ??= err.message;
        record(path, {id:'private', stamp:'private'});
        return;
      }
      if (!['EACCES', 'EPERM', 'ELOOP'].includes(err.code)) throw err;
      problem ??= `Cannot read watch input ${JSON.stringify(path)} (${err.code}).`;
      record(path, {id: 'unreadable', stamp: 'unreadable'});
    }
    function file(path, linked = false) {
      let item;
      try { item = fingerprint(path, linked); }
      catch (err) {
        // An atomic save can remove a path between readdir, stat and open.
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return;
        return inaccessible(err, path);
      }
      if (!item) return;
      seen.set(path, item);
      if (!linked && !item.unavailable) events.file?.(path, item);
      if (path === stylesheet) css = item;
      else record(path, item);
      if (item.embeds || (item.unavailable && path.endsWith('.rt'))) embeds = true;
      if (pkg === 'site' && path === 'site/build.mjs') site = true;
      return item.id;
    }
    function tree(dir, vendored = false) {
      let children;
      try {
        // Package verification includes empty directories and unexpected
        // entries. Never follow or ignore links in the vendored tree.
        if (vendored) {
          const stat = lstatSync(dir, options);
          if (!stat) return;
          const type = stat.isDirectory() ? 'directory' : 'invalid';
          record(dir, {id: type, stamp: type});
          if (!stat.isDirectory()) return;
        }
        children = readdirSync(dir, {withFileTypes: true});
        events.directory?.(dir);
      }
      catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
        return inaccessible(err, dir);
      }
      for (const child of children) {
        if (!vendored && (child.name === '.hum' || child.name === '.git' || child.name === 'node_modules')) continue;
        const path = join(dir, child.name);
        if (child.isDirectory()) tree(path, vendored);
        else if (vendored && !child.isFile()) record(path, {id: 'invalid', stamp: 'invalid'});
        else file(path, child.isSymbolicLink() || path === modulePath);
      }
    }
    events.directory?.('.');
    if (pkg !== 'lib' && !pkg.startsWith('lib/')) tree(pkg);
    tree('lib');
    tree('hum_packages', true);
    file('hum-packages.lock', true);
    for (const path of workspaceFiles) file(path);
    const cli = file('hum');
    if (modulePath && !seen.has(modulePath)) file(modulePath, true);
    const script = seen.get(modulePath);
    if (pageScript !== undefined && !script?.bytes) problem ??= 'Expected an absolute, readable, regular page module.';
    // An embedded stylesheet is compiler input, not just a host asset. Be
    // conservative rather than attempting to parse includes or expand macros.
    if (css && (site || embeds || script === css)) record(stylesheet, css);
    cache = seen;
    events.finishScan();
    if (css?.unavailable) problem = 'Cannot serve app.css from outside the workspace.';
    if (records.length !== count) { records.length = count; buildChanged = revisionChanged = true; }
    if (buildChanged) build = records.map(({path, item}) => `${path}\0${item.id}`).sort().join('\0');
    if (revisionChanged) revision = records.map(({path, item}) => `${path}\0${item.stamp}`).sort().join('\0');
    return {build, revision, css, script, site, cli, problem};
  };
}

const sameInputs = (a, b, retry) => a && b.build === a.build && b.css?.id === a.css?.id && b.problem === a.problem &&
  (!retry || a.revision === b.revision);

async function nextSave(snapshot, handled, signal, retry, events) {
  let previous = handled ? undefined : snapshot(); // Already known stale: don't wait for another save.
  for (;;) {
    if (previous) await delay(50, undefined, {signal});
    else await events.wait();
    const next = snapshot();
    if (sameInputs(handled, next, retry)) previous = undefined;
    else if (sameInputs(previous, next, retry)) return next;
    else previous = next;
  }
}

// ./hum is a POSIX shell script: a build owns a shell, Docker CLI and tar
// pipeline. Signalling just the shell would leave its children running.
function launch(args, signal, dir) {
  const env = {...process.env, HUM_WATCH_DIR: dir};
  if (args[0] === 'serve' && env.HUM_PAGE_SCRIPT !== undefined) env.HUM_PAGE_SCRIPT = resolve(dir, 'app.js');
  const build = args[0] === 'build';
  const child = spawn('./hum', args, {stdio: build ? ['inherit', 'inherit', 'pipe'] : 'inherit', detached: true, env});
  const diagnostics = build && diagnose(child.stderr, process.stderr, args[1]);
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
  const done = Promise.all([once(child, 'close'), diagnostics]).then(([[code, name]]) => code ?? 128 + constants.signals[name]).finally(async () => {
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
  let server, checked, failed = false, failedRevision, exitCode = 0;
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
  const events = saveEvents(pkg, signal);
  const snapshot = observe(pkg, events);
  function serve(dir) {
    const child = launch(port === undefined ? ['serve', pkg] : ['serve', pkg, port], signal, dir);
    server = child;
    child.done.then(code => {
      if (server === child) quit(code || 1, `Server exited (${code}). Stopping watch.`);
    }, err => quit(1, err.message));
  }
  function failure(reason) {
    failed = true;
    console.error(`${reason} ${server ? 'Still serving the last checked app.' : 'No app is serving yet.'} Fix the error and save to retry.`);
  }
  async function check(inputs) {
    if (inputs.problem) {
      failure(inputs.problem);
      return inputs;
    }
    const compile = checked?.build !== inputs.build;
    // A host-only style edit cannot fix a broken build. An explicit save of a
    // build input can retry (even unchanged bytes after a toolchain failure).
    if (compile && inputs.revision === failedRevision) {
      failure('Stylesheet not applied: the current build has not passed its check.');
      return inputs;
    }
    const candidate = compile ? mkdtempSync(join(staging, 'candidate-')) : undefined;
    try {
      let mode = checked?.mode;
      if (compile) {
        console.error(`Checking ${pkg}…`);
        // The launcher writes only into the private candidate. Its compiler
        // stream and the same hints as ./hum check are visible before the verdict.
        const status = await launch(['build', pkg], signal, candidate).done;
        if (signal.aborted) return;
        if (status !== 0) {
          failure(`Check failed for ${pkg} (exit ${status}).`);
          if (snapshot().revision !== inputs.revision) return;
          failedRevision = inputs.revision;
          return inputs;
        }
      }
      let current = compile ? snapshot() : inputs;
      // Contents alone cannot distinguish A -> B -> A while the compiler
      // was reading B. Check stat revisions across the compile/drain window.
      const stale = () => current.revision !== inputs.revision || current.problem;
      const discard = () => { console.error('Inputs changed during the check. Checking the latest save.'); };
      if (stale()) return discard();
      if (compile) {
        mode = inputs.site ? 'site' : readFileSync(join(candidate, 'mode'), 'utf8');
        if (!['live', 'http', 'site'].includes(mode)) throw new Error(`Invalid checked app mode for ${pkg}.`);
        if (current.script) {
          if (mode !== 'http') {
            failure('A page module requires an HTTP router.');
            return current;
          }
          // Stage before drain. A save during shutdown can then restart
          // the old executable with its own module, not the worktree copy.
          writeFileSync(join(candidate, 'app.js'), current.script.bytes);
        }
      }
      const restart = !server || (compile && (mode !== 'live' || checked.mode !== 'live' || current.cli !== checked.cli)) ||
        !!current.css?.bytes !== !!checked.css?.bytes;
      if (server && restart) {
        const old = server;
        server = undefined;
        old.stop();
        await old.done;
        if (signal.aborted) return;
        current = snapshot();
        if (stale()) {
          serve(checked.dir);
          return discard();
        }
      }
      // Only this synchronous publication step can change files used by
      // serve. New live documents see the binary via its stable path.
      const dir = server?.dir ?? candidate ?? checked.dir;
      const styleChanged = current.css?.id !== checked?.css?.id;
      if (!current.site && (dir !== checked?.dir || styleChanged)) {
        const dest = join(dir, 'app.css');
        if (current.css?.bytes) {
          writeFileSync(dest + '.new', current.css.bytes);
          renameSync(dest + '.new', dest);
        } else rmSync(dest, {force: true});
      }
      if (compile) {
        const output = join('.hum/bin', pkg);
        mkdirSync(output, {recursive: true});
        renameSync(join(candidate, 'rattle-licenses.tar.gz'), '.hum/bin/rattle-licenses.tar.gz');
        renameSync(join(candidate, 'app'), join(output, basename(pkg)));
      }
      if (!server) serve(dir);
      if (checked && dir !== checked.dir) rmSync(checked.dir, {recursive: true, force: true});
      checked = {...current, dir, mode};
      if (failed) console.error(`Recovered: ${pkg} ${compile ? 'passed its check' : 'matches the last checked build'}.`);
      failed = false;
      failedRevision = undefined;
      if (compile) console.error(`Checked ${pkg}. ${mode === 'http' ? 'Starting a new HTTP application.' : mode === 'site' ? 'Refresh to see the rebuilt site.' : 'Refresh to open a new session.'}`);
      else if (styleChanged) console.error('Updated app.css. Refresh to see the stylesheet.');
      return current;
    } finally {
      if (candidate && candidate !== checked?.dir) rmSync(candidate, {recursive: true, force: true});
    }
  }
  try {
    let inputs = snapshot();
    while (!signal.aborted) {
      const handled = await check(inputs);
      if (!signal.aborted) inputs = await nextSave(snapshot, handled, signal, failedRevision !== undefined, events);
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
