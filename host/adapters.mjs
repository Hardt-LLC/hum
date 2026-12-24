import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Generated apps ship the framework's pins, not its development tools. Keep
// optional packages under host/ so the app can have its own npm workspace.
const features = new Map([['postgres', ['pg', 'pg-protocol']], ['identity', ['jose', 'oauth4webapi']], ['websocket', ['ws']], ['redis', ['ioredis']], ['s3', ['aws4']]]);
// npm ci can treat a symlinked staging prefix as an extra package missing from the lock.
const install = (dir, command) => execFileSync('npm', [command, '--prefix', realpathSync(dir),
  '--ignore-scripts', '--no-audit', '--no-fund'], {stdio: 'inherit'});
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (dir, file, value) => writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n');

export function writeAdapterPins(dir, requested, lock) {
  const versions = lock.packages[''].dependencies;
  const dependencies = {};
  const packages = {'': {name: 'hum-adapters', dependencies}};
  // All pinned runtime packages are pure JS and use a flat dependency tree.
  // Never copy node_modules or application metadata into an image context.
  function include(name) {
    const path = `node_modules/${name}`;
    if (packages[path]) return;
    const pkg = lock.packages[path];
    if (!pkg?.integrity || pkg.dev) throw new Error(`Missing runtime pin: ${name}`);
    packages[path] = pkg;
    for (const dep of Object.keys({...pkg.dependencies, ...pkg.optionalDependencies})) include(dep);
  }
  for (const key of requested) {
    for (const name of features.get(key)) {
      dependencies[name] = versions[name];
      include(name);
    }
  }
  save(dir, 'package.json', {...packages[''], private: true});
  save(dir, 'package-lock.json', {name: 'hum-adapters', lockfileVersion: 3, requires: true, packages});
}

function main([operation, ...args]) {
  const checkout = existsSync('host/new.mjs');
  const selected = new Set();
  let dir;
  if (operation === 'add' && args.length && args.every(key => features.has(key))) {
    if (checkout) return install(process.cwd(), 'install');
    const file = 'host/package.json';
    const previous = existsSync(file) ? json(file) : undefined;
    if (previous && previous.name !== 'hum-adapters') throw new Error('Expected a Hum-managed host/package.json.');
    for (const [key, names] of features) if (args.includes(key) || previous?.dependencies[names[0]]) selected.add(key);
    dir = 'host';
  } else if (operation === 'release' && args.length === 1) {
    for (const [key, names] of features) {
      if (names.every(name => existsSync(`${checkout ? '' : 'host/'}node_modules/${name}/package.json`))) selected.add(key);
    }
    dir = args[0];
  } else {
    console.error('Usage: ./hum add {postgres|identity|websocket|redis|s3} ...');
    process.exitCode = 2;
    return;
  }
  if (!selected.size) return;
  writeAdapterPins(dir, selected, json(checkout ? 'package-lock.json' : 'host/runtime-lock.json'));
  install(dir, 'ci');
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) main(process.argv.slice(2));
