import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Source directory, regular files, and (only for the example) destination directory.
export const template = [
  ['.', ['.bazelrc', '.bazelversion', '.gitignore', 'MODULE.bazel', 'LICENSE', 'hum']],
  ['lib/hum', ['BUILD.bazel']],
  ['lib/hum/src', ['lib.rt', 'dispatch.rt', 'route.rt', 'wire.rt', 'view.rt', 'http.rt', 'bind.rt', 'json.rt', 'store.rt',
    'sql.rt', 'jobs.rt', 'openapi.rt', 'files.rt', 'streams.rt', 'native.rt', 'http_tests.rt', 'tests.rt']],
  ['lib/hum/proofs', ['Lib.antt']],
  ['lib/hum/specs', ['Lib.antt']],
  ['deploy', ['Caddyfile', 'compose.yaml', 'keys.yaml', 'identity.yaml', 'Dockerfile']],
  ['host', ['worker.mjs', 'policy.mjs', 'server.mjs', 'http.mjs', 'auth.mjs', 'engine.mjs', 'store.mjs', 'sql.mjs', 'sql-worker.mjs',
    'identity.mjs', 'database.mjs', 'postgres.mjs', 'adapters.mjs', 'doctor.mjs', 'migrate.mjs',
    'security.mjs', 'files.mjs', 'streams.mjs', 'operations.mjs', 'inspect.mjs', 'export.mjs', 'watch.mjs']],
  ['web', ['hum.js', 'wire.mjs', 'local.js', 'machine.js', 'process.js', 'elf-license.txt']],
];

export function createProject(destination, example = 'counter') {
  if (!['counter', 'server', 'dispatch'].includes(example)) throw new Error('Unknown starter.');
  const project = resolve(destination);
  const filesets = [...template,
    [`examples/${example}`, ['BUILD.bazel', 'app.css'], 'app'],
    [`examples/${example}/src`, ['main.rt'], 'app/src'],
  ];
  // Claim the destination before entering the cleanup scope. Never reuse an existing path.
  mkdirSync(project);
  try {
    for (const [from, files, to = from] of filesets) {
      const dir = join(project, to);
      if (to !== '.') mkdirSync(dir, { recursive: true });
      for (const file of files) {
        const source = join(root, from, file);
        const target = join(dir, file);
        if (!lstatSync(source).isFile()) throw new Error(`Expected a regular file: ${source}`);
        if (to === 'app' && file === 'BUILD.bazel') {
          const build = readFileSync(source, 'utf8');
          writeFileSync(target, build.replace(`name = "${example}"`, 'name = "app"'));
        } else if (from === 'deploy' && file === 'compose.yaml') {
          const compose = readFileSync(source, 'utf8');
          writeFileSync(target, compose.replace('hum-desk:local', 'hum-app:local'));
        } else {
          copyFileSync(source, target);
        }
      }
    }
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    delete lock.packages[''].devDependencies;
    for (const [key, pkg] of Object.entries(lock.packages)) if (pkg.dev) delete lock.packages[key];
    writeFileSync(join(project, 'host/runtime-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    chmodSync(join(project, 'hum'), 0o755);
  } catch (error) {
    rmSync(project, { recursive: true, force: true });
    throw error;
  }
  return project;
}

// Node resolves symlinks for import.meta.url, but not for argv[1].
if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  const example = new Map([['--server', 'server'], ['--sql', 'dispatch']]).get(process.argv[2]);
  const destination = process.argv[example ? 3 : 2];
  if (process.argv.length !== (example ? 4 : 3) || !destination || destination.startsWith('--')) {
    console.error('Usage: ./hum new [--server|--sql] <destination>');
    process.exitCode = 1;
  } else {
    try {
      console.log(`Created Hum project at ${createProject(destination, example)}\nRun ./hum watch there, then edit app/src/main.rt and refresh after the build.`);
    } catch (error) {
      console.error(error.code === 'EEXIST' ? `Destination already exists: ${destination}` : `Could not create project: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
