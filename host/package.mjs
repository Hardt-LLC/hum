import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lock = 'hum-packages.lock', vendor = 'hum_packages', stage = '.hum-package-write';
const MiB = 1024 * 1024, maxPackages = 64, maxFiles = 256, maxBytes = 8 * MiB;
const usage = `Usage: ./hum package search [TEXT]
       ./hum package versions NAME
       ./hum package {install|update} NAME EXACT_VERSION
       ./hum package install NAME github OWNER/REPO COMMIT PACKAGE_PATH
       ./hum package install NAME local PROJECT_RELATIVE_PACKAGE_PATH
       ./hum package {list|verify|restore}
       ./hum package status [--json]`;
const check = (condition, message) => { if (!condition) throw new Error(message); };
const info = path => lstatSync(path, { throwIfNoEntry: false });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const shape = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const matches = (value, regex) => typeof value === 'string' && regex.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Releases refer only to reviewed files shipped beside this CLI. Keep earlier
// snapshots and their module digests immutable when adding a new version.
const bundledRoot = fileURLToPath(new URL('../', import.meta.url));
const release = (path, hash) => ({ path, files: { 'lib.rt': hash } });
const catalog = {
  hum_csv: { summary: 'Write quoted UTF-8 CSV records with embedded line breaks.', versions: {
    '0.1.0': release('lib/hum_csv', '7a87a8bbfb26da7b62d0e555eda0dffc26dd31636d1366572b64325ede2bc358'),
  } },
  hum_keyset: { summary: 'Page ascending positive integer IDs with bounded keyset cursors.', versions: {
    '0.1.0': release('lib/hum_keyset', '2eb9bfb9b9b75c73aa66e5e769b30ea2b5c3db69f3074239bce8a7974b885aeb'),
  } },
  hum_selection: { summary: 'Validate repeated item IDs and return complete results in request order.', versions: {
    '0.1.0': release('lib/hum_selection', '58579a81acd1c8d6e7942c9311ceb8b198d15190ab1b3d6faeaaaecbe7ecceea'),
  } },
  hum_pagination: { summary: 'Validate offset cursors and page sizes; slice ordered collections.', versions: {
    '0.1.0': release('lib/hum_pagination', 'ed703be9da2525d2eacda018273becd0b6cc792ad7aa139cbda83f41f98588f2'),
  } },
  hum_records: { summary: 'Mount a revision-checked text records API with SQL migrations.', versions: {
    '0.1.0-alpha.11': release('lib/hum_records', 'feb0a6b51166ce4adef36e06e2d0f344d07403b645736fc7a0427c069049c9d9'),
    '0.1.0-alpha.10': release('lib/hum_records/releases/alpha_10', 'f4613263d537f217492c5082aeafd7b1f3e6ca841a546f8d520c3cf0205b77db'),
  } },
};
function catalogVersions(name) {
  check(typeof name === 'string' && Object.hasOwn(catalog, name), 'Unknown catalog package. Use package search.');
  return catalog[name].versions;
}
function catalogRelease(name, version) {
  const versions = catalogVersions(name);
  check(typeof version === 'string' && Object.hasOwn(versions, version), `Unknown catalog version. Use package versions ${name}.`);
  return versions[version];
}
function portable(part) {
  return part.length <= 100 && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) && !part.endsWith('.') &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part);
}
function safePath(path) {
  return typeof path === 'string' && path.length <= 512 && path.split('/').length <= 16 && path.split('/').every(portable);
}
function modulePath(path) {
  return safePath(path) && /^(?:[a-z_][a-z0-9_]*\/)*[a-z_][a-z0-9_]*\.rt$/.test(path);
}
function validatePackage({ name, source }) {
  check(matches(name, /^[a-z][a-z0-9_]{0,63}$/) && portable(name) && !['hum', 'std', 'core'].includes(name), 'Invalid or reserved package name.');
  if (source?.type === 'catalog') {
    check(shape(source, ['type', 'version']), 'Invalid catalog source.');
    catalogRelease(name, source.version);
    return;
  }
  check(object(source) && (source.path === '.' || safePath(source.path)), 'Unsafe package source path.');
  if (source.type === 'github') {
    check(shape(source, ['type', 'repo', 'commit', 'path']) && matches(source.repo, /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/) &&
      matches(source.commit, /^[0-9a-f]{40}$/), 'Expected GitHub OWNER/REPO and a full lowercase commit SHA.');
  } else {
    check(shape(source, ['type', 'path']) && source.type === 'local' && source.path.split('/')[0].toLowerCase() !== vendor, 'Invalid local snapshot.');
  }
}

function readRegular(path, max) {
  check(info(path)?.isFile(), `Expected regular file: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(s.isFile() && s.size <= max, `Invalid or oversized file: ${path}`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function directory(path) { check(info(path)?.isDirectory(), `Expected directory, not a link: ${path}`); }
function localRoot(source, dir = '.') {
  for (const part of (source.path === '.' ? [] : source.path.split('/')).concat('src')) {
    dir = join(dir, part);
    directory(dir);
  }
  return dir;
}
// A source package contains only lowercase .rt modules below src/. Never copy
// sibling BUILD files, repository metadata, tools, or package-supplied scripts.
function localFiles(root, retiring = false) {
  const files = [];
  let bytes = 0, entries = 0;
  function visit(prefix) {
    if (retiring) accessSync(join(root, prefix), constants.W_OK | constants.X_OK);
    const dir = opendirSync(join(root, prefix));
    let count = 0;
    try {
      for (let entry; (entry = dir.readSync());) {
        const path = prefix + entry.name;
        check(++entries <= 2 * maxFiles && safePath(path), `Unsafe or oversized source tree: ${root}`);
        count++;
        if (entry.isDirectory() && /^[a-z_][a-z0-9_]*$/.test(entry.name)) visit(path + '/');
        else {
          check(entry.isFile() && modulePath(path), `Expected a regular Rattle module: ${path}`);
          const size = lstatSync(join(root, path)).size;
          bytes += size;
          check(files.length < maxFiles && size <= MiB && bytes <= maxBytes, `Package exceeds source limits: ${root}`);
          files.push(path);
        }
      }
    } finally { dir.closeSync(); }
    check(count, `Empty source directory: ${join(root, prefix)}`);
  }
  visit('');
  return files.sort();
}
function generatedBuild(name) {
  return `load("@rattle//bazel:rules.bzl", "rattle_library")\n\nrattle_library(\n    name = "${name}",\n    const_eval = True,\n    deps = ["//lib/hum", "@rattle//library/std"],\n)\n`;
}
function parseLock() {
  if (!info(lock)) { check(!info(vendor), `Found ${vendor} without ${lock}.`); return []; }
  const data = JSON.parse(readRegular(lock, 8 * MiB));
  check(shape(data, ['version', 'packages']) && data.version === 1 && Array.isArray(data.packages) && data.packages.length <= maxPackages, 'Unsupported package lock.');
  const names = new Set();
  for (const pkg of data.packages) {
    check(shape(pkg, ['name', 'source', 'files']), 'Invalid package lock entry.');
    validatePackage(pkg);
    check(!names.has(pkg.name), `Duplicate locked package: ${pkg.name}`);
    names.add(pkg.name);
    check(object(pkg.files) && Object.hasOwn(pkg.files, 'lib.rt') && Object.keys(pkg.files).length <= maxFiles, 'Invalid source manifest; expected lib.rt.');
    for (const [path, hash] of Object.entries(pkg.files)) {
      check(modulePath(path) && matches(hash, /^[a-f0-9]{64}$/), `Invalid locked source entry: ${path}`);
    }
    if (pkg.source.type === 'catalog') {
      const reviewed = catalogRelease(pkg.name, pkg.source.version).files;
      sameFiles(Object.keys(reviewed), pkg.files, pkg.name);
      for (const [path, hash] of Object.entries(reviewed)) check(pkg.files[path] === hash, `Catalog integrity mismatch: ${pkg.name}/src/${path}`);
    }
  }
  return data.packages;
}
function sameFiles(paths, files, name) {
  check(paths.length === Object.keys(files).length && paths.every(path => Object.hasOwn(files, path)), `Source file set changed: ${name}`);
}
function verifyPackage(pkg, base, retiring = false) {
  directory(base);
  if (retiring) accessSync(base, constants.W_OK | constants.X_OK);
  const entries = readdirSync(base);
  check(entries.length === 2 && entries.includes('src') && entries.includes('BUILD.bazel'), `Unexpected package contents: ${base}`);
  check(readRegular(join(base, 'BUILD.bazel'), 4096).equals(Buffer.from(generatedBuild(pkg.name))), `Generated BUILD.bazel changed: ${base}`);
  const src = join(base, 'src');
  directory(src);
  const paths = localFiles(src, retiring);
  sameFiles(paths, pkg.files, pkg.name);
  for (const path of paths) check(digest(readRegular(join(src, path), MiB)) === pkg.files[path], `Integrity mismatch: ${base}/src/${path}`);
}
// Writers stop at the first failure. Status consumes the same inspection to
// report independent problems together; it never fetches or repairs inputs.
function* inspect(packages) {
  if (info(vendor)) {
    directory(vendor);
    const names = new Set(packages.map(pkg => pkg.name));
    for (const name of readdirSync(vendor).sort()) if (!names.has(name)) {
      yield {name, state:'untracked', detail:`Untracked entry: ${JSON.stringify(`${vendor}/${name}`)}`,
        advice:`Review this entry and move it outside ${vendor}/ before restoring.`};
    }
  }
  for (const pkg of packages) {
    const {name} = pkg, base = join(vendor, name);
    try {
      if (!info(base)) {
        yield {name, pkg, state:'missing', detail:`Missing locked package: ${base}.`, advice:'Run ./hum package restore.'};
        continue;
      }
      verifyPackage(pkg, base);
    } catch (error) {
      yield {name, pkg, state:'altered', detail:`${name}: ${error.message}`,
        advice:`Review the changes. To recover the pin, move ${base} outside ${vendor}/, then run ./hum package restore.`};
      continue;
    }
    yield {name, pkg, state:'verified'};
  }
}
function verify(packages, allowMissing) {
  const missing = [];
  for (const entry of inspect(packages)) {
    if (entry.state === 'missing' && allowMissing) missing.push(entry.pkg);
    else check(entry.state === 'verified', entry.detail);
  }
  return missing;
}

export function packageStatus() {
  const entries = [];
  try {
    if (info(stage)) return {ok:false, entries:[{state:'busy', detail:`${stage} exists.`,
      advice:'Wait for the active writer; if interrupted, confirm it stopped before moving its staging directory aside.'}]};
    for (const {pkg, ...entry} of inspect(parseLock())) {
      // Source pins are useful to reviewers; do not duplicate the entire file manifest.
      if (pkg) entry.source = pkg.source;
      entries.push(entry);
    }
  } catch (error) {
    entries.push({state:'invalid', detail:error instanceof SyntaxError ? `Invalid JSON in ${lock}.` : error.message,
      advice:`Inspect ${lock} and ${vendor}/ against the reviewed project; restore the trusted lock before retrying.`});
  }
  return {ok:entries.every(entry => entry.state === 'verified'), entries};
}

export function statusLine(entry) {
  const detail = entry.detail ? JSON.stringify(entry.detail).slice(1, -1) : describe(entry);
  return `${entry.state.toUpperCase()} ${detail}${entry.advice ? ' ' + entry.advice : ''}`;
}

async function download(url, max) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  check(response.ok, `GitHub returned ${response.status} for ${url}`);
  check(Number(response.headers.get('content-length')) <= max, `Response exceeds package limits: ${url}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= max, `Response exceeds package limits: ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function githubFiles({ repo, commit, path }) {
  const prefix = (path === '.' ? '' : path + '/') + 'src/';
  const tree = JSON.parse(await download(`https://api.github.com/repos/${repo}/git/trees/${commit}?recursive=1`, 8 * MiB));
  check(tree.truncated === false && Array.isArray(tree.tree), 'GitHub did not return a complete tree.');
  const files = [];
  let bytes = 0;
  for (const item of tree.tree) {
    if (!item.path.startsWith(prefix)) continue;
    const module = item.path.slice(prefix.length);
    if (item.type === 'tree' && item.mode === '040000' && safePath(module) && /^(?:[a-z_][a-z0-9_]*\/)*[a-z_][a-z0-9_]*$/.test(module)) continue;
    check(item.type === 'blob' && ['100644', '100755'].includes(item.mode) && modulePath(module), `Unsupported GitHub source: ${item.path}`);
    bytes += item.size;
    check(Number.isSafeInteger(item.size) && item.size >= 0 && item.size <= MiB && bytes <= maxBytes && files.length < maxFiles, 'Package exceeds source limits.');
    files.push(module);
  }
  return files.sort();
}
async function materialize(pkg) {
  const { name, source } = pkg;
  const snapshot = source.type === 'catalog' ? catalogRelease(name, source.version) : undefined;
  const files = snapshot ? snapshot.files : pkg.files;
  const local = snapshot ? localRoot(snapshot, bundledRoot) : source.type === 'local' ? localRoot(source) : undefined;
  const paths = local ? localFiles(local) : files ? Object.keys(files).sort() : await githubFiles(source);
  check(paths.includes('lib.rt'), `Missing src/lib.rt: ${name}`);
  if (files) sameFiles(paths, files, name);
  const hashes = Object.create(null);
  let total = 0;
  for (const path of paths) {
    const data = local ? readRegular(join(local, path), MiB) : await download(
      `https://raw.githubusercontent.com/${source.repo}/${source.commit}/${source.path === '.' ? '' : source.path + '/'}src/${path}`, MiB);
    total += data.length;
    check(total <= maxBytes, 'Package exceeds source limits.');
    hashes[path] = digest(data);
    check(!files || hashes[path] === files[path], `Integrity mismatch: ${name}/src/${path}`);
    const dest = join(stage, name, 'src', path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data, { flag: 'wx' });
  }
  // A GitHub tree or hand-edited lock can describe more directories than
  // the offline verifier permits. Reject it before publishing anything.
  if (!local) sameFiles(localFiles(join(stage, name, 'src')), hashes, name);
  writeFileSync(join(stage, name, 'BUILD.bazel'), generatedBuild(name), { flag: 'wx' });
  return { name, source, files: hashes };
}
function describe({ name, source }) {
  const pin = source.type === 'catalog' ? `catalog ${source.version}` : source.type === 'local' ? `local ${source.path}` : `${source.repo}@${source.commit} ${source.path}`;
  return `${name}\t${pin}\t//${vendor}/${name}`;
}
async function main([cmd, ...args]) {
  if (cmd === '--help' || cmd === 'help') { console.log(usage); return; }
  if (cmd === 'search') {
    check(args.length <= 1, usage);
    const query = (args[0] ?? '').trim().toLowerCase();
    for (const [name, { summary, versions }] of Object.entries(catalog)) {
      if (`${name} ${summary}`.toLowerCase().includes(query)) console.log(`${name}\t${Object.keys(versions)[0]}\t${summary}`);
    }
    return;
  }
  if (cmd === 'status') {
    check(!args.length || (args.length === 1 && args[0] === '--json'), usage);
    const status = packageStatus();
    if (args.length) console.log(JSON.stringify(status));
    else if (status.entries.length) for (const entry of status.entries) console.log(statusLine(entry));
    else console.log('No locked packages.');
    if (!status.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'versions') {
    check(args.length === 1, usage);
    for (const version of Object.keys(catalogVersions(args[0]))) console.log(version);
    return;
  }
  let request;
  if (cmd === 'install' || cmd === 'update') {
    const [name, type, a, b, c] = args;
    if (args.length === 2) request = { name, source: { type: 'catalog', version: type } };
    else {
      check(cmd === 'install' && ((type === 'local' && args.length === 3) || (type === 'github' && args.length === 5)), usage);
      request = { name, source: type === 'local' ? { type, path: a } : { type, repo: a, commit: b, path: c } };
    }
    validatePackage(request);
  } else check(['list', 'verify', 'restore'].includes(cmd) && !args.length, usage);
  if (cmd === 'list' || cmd === 'verify') {
    const packages = parseLock();
    if (cmd === 'list') { for (const pkg of packages) console.log(describe(pkg)); }
    else { verify(packages, false); console.log(`Verified ${packages.length} package(s).`); }
    return;
  }
  // Writers share a private, same-filesystem staging directory. Never remove a
  // pre-existing directory (including one left by a killed writer).
  try { mkdirSync(stage, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error(`${stage} exists; another writer may be active.`); throw error; }
  let preserve = false;
  try {
    const packages = parseLock(), missing = verify(packages, cmd !== 'install');
    const pending = request ? [] : missing;
    if (request) {
      const index = packages.findIndex(p => p.name === request.name);
      const previous = packages[index];
      if (cmd === 'update') {
        check(index >= 0 && packages[index].source.type === 'catalog', `Not locked from the catalog: ${request.name}`);
        check(packages[index].source.version !== request.source.version, `Already locked at ${request.source.version}.`);
      } else {
        check(index < 0, `Package already locked: ${request.name}`);
        check(packages.length < maxPackages, 'Too many packages.');
      }
      const locked = await materialize(request);
      if (cmd === 'update') packages[index] = locked; else packages.push(locked);
      pending.push(locked);
      packages.sort((a, b) => a.name < b.name ? -1 : 1);
      const json = JSON.stringify({ version: 1, packages }, null, 2) + '\n';
      check(Buffer.byteLength(json) <= 8 * MiB, 'Package lock exceeds size limit.');
      writeFileSync(join(stage, '.lock'), json, { flag: 'wx' });
      // Publish the lock first: an interrupted writer can leave a missing
      // package, recoverable with restore, but never an unpinned usable one.
      // For an update, first retire the verified old directory. A crash on
      // either side of the lock rename leaves an absent, restorable package.
      const destination = join(vendor, request.name), retired = join(stage, '.previous');
      const replacing = previous && !missing.includes(previous);
      if (replacing) renameSync(destination, retired);
      try {
        // An editor may have saved since the first scan. Check the exact tree
        // we would discard, including permissions needed to remove it.
        if (replacing) verifyPackage(previous, retired, true);
        check(!info(destination), `Package appeared during installation: ${destination}`);
        renameSync(join(stage, '.lock'), lock);
      } catch (error) {
        if (replacing) {
          preserve = true;
          check(!info(destination), `Concurrent edit: recover the previous package from ${retired}.`);
          renameSync(retired, destination);
          preserve = false;
        }
        throw error;
      }
    } else {
      for (const pkg of missing) await materialize(pkg);
    }
    if (pending.length && !info(vendor)) mkdirSync(vendor);
    for (const pkg of pending) renameSync(join(stage, pkg.name), join(vendor, pkg.name));
    console.log(request ? `${cmd === 'update' ? 'Updated' : 'Installed'} ${describe(request)}` : `Restored ${missing.length} package(s).`);
  } finally { if (!preserve) rmSync(stage, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  main(process.argv.slice(2)).catch(error => { console.error(`Package error: ${error.message}`); process.exitCode = 1; });
}
