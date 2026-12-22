import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeAdapterPins } from './adapters.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Source directory, regular files, and (only for the example) destination directory.
export const template = [
  ['.', ['.bazelrc', '.bazelversion', '.gitignore', 'MODULE.bazel', 'LICENSE', 'hum']],
  ['lib/hum', ['BUILD.bazel']],
  ['lib/hum/src', ['lib.rt', 'dispatch.rt', 'route.rt', 'wire.rt', 'view.rt', 'http.rt', 'bind.rt', 'json.rt', 'store.rt',
    'sql.rt', 'query.rt', 'jobs.rt', 'openapi.rt', 'files.rt', 'streams.rt', 'native.rt', 'middleware.rt', 'verified.rt',
    'http_tests.rt', 'tests.rt']],
  ['lib/hum/src/openapi', ['typed.rt']],
  ['lib/hum/src/native', ['auth.rt', 'persistence.rt', 'postgres.rt']],
  ['lib/hum/src/native/postgres', ['wire.rt']],
  ['lib/hum/src/query', ['model.rt']],
  ['lib/hum/proofs', ['Lib.antt']],
  ['lib/hum/specs', ['Lib.antt']],
  ...['lib/hum_csv', 'lib/hum_pagination', 'lib/hum_records', 'lib/hum_records/releases/alpha_10'].flatMap(dir => [
    [dir, ['BUILD.bazel']], [`${dir}/src`, ['lib.rt']],
  ]),
  ['deploy', ['Caddyfile', 'compose.yaml', 'keys.yaml', 'identity.yaml', 'compat.yaml', 'Dockerfile']],
  ['deploy/pg-tunnel', ['Dockerfile', 'main.go', 'go.mod', 'go.sum']],
  ['host', ['worker.mjs', 'policy.mjs', 'server.mjs', 'http.mjs', 'auth.mjs', 'engine.mjs', 'store.mjs', 'sql.mjs', 'sql-worker.mjs', 'sqlite-file.mjs',
    'identity.mjs', 'accounts.mjs', 'database.mjs', 'postgres.mjs', 'redis.mjs', 'adapters.mjs', 'doctor.mjs', 'migrate.mjs',
    'format.sh', 'diagnostics.mjs', 'openapi.mjs', 'package.mjs', 'pg-tunnel.sh', 'deploy.sh',
    'security.mjs', 'files.mjs', 's3.mjs', 'streams.mjs', 'operations.mjs', 'inspect.mjs', 'export.mjs', 'watch.mjs', 'testing.mjs']],
  ['web', ['hum.js', 'visit.js', 'wire.mjs', 'local.js', 'machine.js', 'process.js', 'elf-license.txt']],
];

const flags = new Map([['--server', 'server'], ['--api', 'api'], ['--sql', 'dispatch'], ['--jobs', 'jobs'], ['--fieldnotes', 'fieldnotes'], ['--relay', 'relay'], ['--triage', 'triage'], ['--oncall', 'oncall'], ['--native', 'native']]);
const sqlApps = new Set(['api', 'dispatch', 'jobs', 'fieldnotes', 'triage', 'oncall']);
const examples = new Set(['counter', ...flags.values()]);
function appFiles(example) {
  return [
    [`examples/${example}`, ['api', 'jobs', 'native'].includes(example) ? ['BUILD.bazel'] : ['BUILD.bazel', 'app.css'], 'app'],
    [`examples/${example}/src`, example === 'triage' ? ['main.rt', 'pages.rt', 'billing.rt'] : ['main.rt'], 'app/src'],
    ...(example === 'server' ? [['tests', ['board.test.mjs']]] : []),
    ...(example === 'relay' ? [['examples/relay', ['app.js'], 'app'], ['tests', ['relay.test.mjs']]] : []),
    ...(example === 'api' ? [['tests', ['records.test.mjs']]] : []),
    ...(['triage', 'oncall'].includes(example) ? [['tests', [`${example}.test.mjs`]]] : []),
  ];
}
// The installed generator reads the same regular files as a checkout. Never package a whole directory.
export const cliFiles = [...template, ...Array.from(examples).flatMap(appFiles)]
  .flatMap(([dir, files]) => files.map(file => join(dir, file))).concat('host/new.mjs', 'host/generate.mjs',
    'host/generate-admin.mjs', 'host/generate-desk.mjs', 'host/admin.css', 'host/generate-query.mjs', 'host/ci.yml', 'package-lock.json');

export function createProject(destination, example = 'counter', ci = false, customize, postgres = false) {
  if (!examples.has(example)) throw new Error('Unknown starter.');
  const project = resolve(destination);
  const filesets = [...template, ...appFiles(example)];
  // The installed templates are private. The generated sources follow the
  // caller's umask so a capability-free Linux builder can read a normal project.
  const allowed = ~process.umask();
  // Claim the destination before entering the cleanup scope. Never reuse an existing path.
  mkdirSync(project, {mode: 0o700});
  try {
    for (const [from, files, to = from] of filesets) {
      const dir = join(project, to);
      if (to !== '.') mkdirSync(dir, { recursive: true });
      for (const file of files) {
        const source = join(root, from, file);
        const target = join(dir, file);
        const info = lstatSync(source);
        if (!info.isFile()) throw new Error(`Expected a regular file: ${source}`);
        if (to === 'app' && file === 'BUILD.bazel') {
          const build = readFileSync(source, 'utf8');
          writeFileSync(target, build.replace(`name = "${example}"`, 'name = "app"'));
        } else if (from === 'deploy' && file === 'compose.yaml') {
          const compose = readFileSync(source, 'utf8');
          writeFileSync(target, compose.replace('hum-desk:local', 'hum-app:local'));
        } else {
          copyFileSync(source, target);
          const mode = (file === 'hum' ? 0o755 : 0o644) & allowed;
          if ((info.mode & 0o7777) !== mode) chmodSync(target, mode);
        }
      }
    }
    // include_str! resolves inside src/. Keep one editable stylesheet for both transports.
    if (example === 'server' || example === 'dispatch') symlinkSync('../app.css', join(project, 'app/src/app.css'));
    if (ci) {
      const workflow = join(project, '.github/workflows/hum.yml');
      mkdirSync(join(project, '.github/workflows'), {recursive: true});
      copyFileSync(join(root, 'host/ci.yml'), workflow);
      chmodSync(workflow, 0o644 & allowed);
    }
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    delete lock.packages[''].devDependencies;
    for (const [key, pkg] of Object.entries(lock.packages)) if (pkg.dev) delete lock.packages[key];
    writeFileSync(join(project, 'host/runtime-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    if (example === 'relay') writeAdapterPins(join(project, 'host'), ['websocket'], lock);
    if (postgres) writeAdapterPins(join(project, 'host'), ['postgres'], lock);
    customize?.(project);
    chmodSync(project, 0o755 & allowed);
  } catch (error) {
    rmSync(project, { recursive: true, force: true });
    throw error;
  }
  return project;
}

// Node resolves symlinks for import.meta.url, but not for argv[1].
if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list') {
    console.log('default      Interactive counter\n--server     HTML and task API\n--api        Versioned records\n--sql        Dispatch handoff log\n--jobs       Report queue\n--fieldnotes Community journal\n--relay      WebSocket room\n--triage     Team inbox\n--oncall     Incident desk\n--native     Rattle HTTP counter');
    process.exit(0);
  }
  const destination = args.pop();
  const options = new Set(args);
  const starters = args.filter(arg => !['--ci', '--postgres', '--dry-run'].includes(arg));
  const example = starters.length === 0 ? 'counter' : flags.get(starters[0]);
  const postgres = options.has('--postgres'), ci = options.has('--ci');
  if (!example || starters.length > 1 || options.size !== args.length || !destination || destination.startsWith('-') || (postgres && !sqlApps.has(example))) {
    console.error(`Usage: hum new --list | hum new [${[...flags.keys()].join('|')}] [--postgres] [--ci] [--dry-run] <destination>`);
    process.exitCode = 1;
  } else {
    try {
      if (options.has('--dry-run')) {
        if (lstatSync(destination, {throwIfNoEntry:false})) throw new Error(`Destination already exists: ${destination}`);
        if (!lstatSync(dirname(resolve(destination))).isDirectory()) throw new Error('Expected a parent directory.');
        console.log(`Would create ${resolve(destination)} from examples/${example}${ci ? ' with GitHub Actions' : ''}. No files written.`);
      } else console.log(`Created Hum project at ${createProject(destination, example, ci, undefined, postgres)}`);
      const start = ['fieldnotes', 'triage'].includes(example) ? 'HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum watch' :
        example === 'relay' ? './hum add websocket && HUM_PAGE_SCRIPT="$PWD/app/app.js" ./hum watch' :
        example === 'oncall' ? 'HUM_VISITS=1 ./hum watch' :
        example === 'native' ? './hum build && ./hum native' : './hum watch';
      if (postgres) console.log('Pinned PostgreSQL adapter: run npm ci --prefix host --ignore-scripts and set HUM_DATABASE to a PostgreSQL URL before starting.');
      console.log(`Inside that directory, run ./hum doctor, then ${start}. Edit app/src/main.rt to rebuild.`);
      if (sqlApps.has(example)) console.log('For SQLite, use Node 24.16+ LTS or 26.1+.');
      if (example === 'jobs') console.log('Once running, GET http://127.0.0.1:4317/reports to see completed jobs.');
    } catch (error) {
      console.error(error.code === 'EEXIST' ? `Destination already exists: ${destination}` : `Could not create project: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
