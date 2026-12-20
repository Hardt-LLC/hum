import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const lock = 'hum-packages.lock', vendor = 'hum_packages', stage = '.hum-package-write';
const MiB = 1024 * 1024, maxPackages = 64, maxFiles = 256, maxBytes = 8 * MiB;
const usage = `Usage: ./hum package install NAME github OWNER/REPO COMMIT PACKAGE_PATH
       ./hum package install NAME local PROJECT_RELATIVE_PACKAGE_PATH
       ./hum package {list|verify|restore}`;
const check = (condition, message) => { if (!condition) throw new Error(message); };
const info = path => lstatSync(path, { throwIfNoEntry: false });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const shape = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const matches = (value, regex) => typeof value === 'string' && regex.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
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
function localRoot(source) {
  let dir = '.';
  for (const part of (source.path === '.' ? [] : source.path.split('/')).concat('src')) {
    dir = join(dir, part);
    directory(dir);
  }
  return dir;
}
// A source package contains only lowercase .rt modules below src/. Never copy
// sibling BUILD files, repository metadata, tools, or package-supplied scripts.
function localFiles(root) {
  const files = [];
  let bytes = 0, entries = 0;
  function visit(prefix) {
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
  }
  return data.packages;
}
function sameFiles(paths, files, name) {
  check(paths.length === Object.keys(files).length && paths.every(path => Object.hasOwn(files, path)), `Source file set changed: ${name}`);
}
function verify(packages, allowMissing) {
  const names = new Set(packages.map(pkg => pkg.name));
  if (info(vendor)) {
    directory(vendor);
    for (const name of readdirSync(vendor)) check(names.has(name), `Untracked entry: ${vendor}/${name}`);
  }
  const missing = [];
  for (const pkg of packages) {
    const base = join(vendor, pkg.name), src = join(base, 'src');
    if (!info(base) && allowMissing) { missing.push(pkg); continue; }
    directory(base);
    const entries = readdirSync(base);
    check(entries.length === 2 && entries.includes('src') && entries.includes('BUILD.bazel'), `Unexpected package contents: ${base}`);
    check(readRegular(join(base, 'BUILD.bazel'), 4096).equals(Buffer.from(generatedBuild(pkg.name))), `Generated BUILD.bazel changed: ${base}`);
    directory(src);
    const paths = localFiles(src);
    sameFiles(paths, pkg.files, pkg.name);
    for (const path of paths) check(digest(readRegular(join(src, path), MiB)) === pkg.files[path], `Integrity mismatch: ${base}/src/${path}`);
  }
  return missing;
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
  const { name, source, files } = pkg;
  const local = source.type === 'local' ? localRoot(source) : undefined;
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
  return `${name}\t${source.type === 'local' ? 'local ' + source.path : `${source.repo}@${source.commit} ${source.path}`}\t//${vendor}/${name}`;
}
async function main([cmd, ...args]) {
  if (cmd === '--help' || cmd === 'help') { console.log(usage); return; }
  let install;
  if (cmd === 'install') {
    const [name, type, a, b, c] = args;
    check((type === 'local' && args.length === 3) || (type === 'github' && args.length === 5), usage);
    install = { name, source: type === 'local' ? { type, path: a } : { type, repo: a, commit: b, path: c } };
    validatePackage(install);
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
  try {
    const packages = parseLock(), missing = verify(packages, cmd === 'restore');
    if (install) {
      check(!packages.some(p => p.name === install.name), `Package already locked: ${install.name}`);
      check(packages.length < maxPackages, 'Too many packages.');
      missing.push(install);
    }
    for (const pkg of missing) {
      const locked = await materialize(pkg);
      if (install) packages.push(locked);
    }
    if (install) {
      packages.sort((a, b) => a.name < b.name ? -1 : 1);
      const json = JSON.stringify({ version: 1, packages }, null, 2) + '\n';
      check(Buffer.byteLength(json) <= 8 * MiB, 'Package lock exceeds size limit.');
      writeFileSync(join(stage, '.lock'), json, { flag: 'wx' });
      // Publish the lock first: an interrupted writer can leave a missing
      // package, recoverable with restore, but never an unpinned usable one.
      renameSync(join(stage, '.lock'), lock);
    }
    if (missing.length && !info(vendor)) mkdirSync(vendor);
    for (const pkg of missing) renameSync(join(stage, pkg.name), join(vendor, pkg.name));
    console.log(install ? `Installed ${describe(install)}` : `Restored ${missing.length} package(s).`);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
main(process.argv.slice(2)).catch(error => { console.error(`Package error: ${error.message}`); process.exitCode = 1; });
