import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeAdapterPins } from './adapters.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const catalog = JSON.parse(readFileSync(join(root, 'host/starters.json'), 'utf8'));
export const starters = Object.entries(catalog.apps);

// Both the Pages publisher and the installed generator use these regular-file lists.
export const template = ['native.files', 'hosted.files'].flatMap(file =>
  readFileSync(join(root, 'host', file), 'utf8').trim().split('\n').map(row => {
    const [dir, ...names] = row.trim().split(/\s+/);
    return [dir, names];
  }));
const flags = new Map(starters.filter(([, app]) => app.archive && app.archive !== 'starter')
  .map(([example, app]) => [`--${app.archive}`, example]));
const sqlApps = new Set(['api', 'dispatch', 'jobs', 'fieldnotes', 'triage', 'oncall']);
function appFiles(example) {
  const {files = [], tests = [], project = []} = catalog.apps[example];
  return [[`examples/${example}`, ['BUILD.bazel', 'src/main.rt', ...files], 'app'], ['tests', tests], ['.', project]];
}
const preview = readFileSync(join(root, 'host/preview.files'), 'utf8').trim().split('\n').map(row => {
  const [dir, ...files] = row.split(/\s+/);
  return [dir, files];
});
export const cliFiles = [...new Set([...template, ...preview, ...starters.flatMap(([name]) => appFiles(name))]
  .flatMap(([dir, files]) => files.map(file => join(dir, file))).concat(catalog.cli))];

export function createProject(destination, example = 'counter', ci = false, customize, postgres = false) {
  if (!Object.hasOwn(catalog.apps, example) || !catalog.apps[example].archive) throw new Error('Unknown starter.');
  const project = resolve(destination);
  const filesets = [...template, ...appFiles(example)];
  // The installed templates are private. The generated sources follow the
  // caller's umask so a capability-free Linux builder can read a normal project.
  const allowed = ~process.umask();
  // Claim the destination before entering the cleanup scope. Never reuse an existing path.
  mkdirSync(project, {mode: 0o700});
  try {
    for (const [from, files, to = from] of filesets) {
      for (const file of files) {
        const source = join(root, from, file);
        const target = join(project, to, file);
        mkdirSync(dirname(target), {recursive: true});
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
    // include_str! resolves inside src/. Both transports share the editable assets.
    for (const file of catalog.apps[example].embed ?? []) symlinkSync(`../${file}`, join(project, 'app/src', file));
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
      if (example === 'triage') {
        console.log('Open that directory in your coding agent and read AGENTS.md. Run ./hum doctor, then ./hum preview for a disposable local inbox.');
        console.log('Use sample data only. Run ./hum audit --json for fast source checks, then ./hum preview --check to test access without leaving a server running.');
      } else {
        const start = example === 'fieldnotes' ? 'HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum watch' :
          example === 'relay' ? './hum add websocket && HUM_PAGE_SCRIPT="$PWD/app/app.js" ./hum watch' :
          example === 'oncall' ? 'HUM_VISITS=1 ./hum watch' : './hum watch';
        console.log(`Inside that directory, run ./hum doctor, then ${start}. Edit app/src/main.rt to rebuild. Run ./hum audit to review source without a build.`);
      }
      if (postgres) console.log('Pinned PostgreSQL adapter: run npm ci --prefix host --ignore-scripts and set HUM_DATABASE to a PostgreSQL URL before starting.' +
        (example === 'triage' ? ' This is for persistent servers only. Private preview always uses temporary SQLite.' : ''));
      if (sqlApps.has(example)) console.log('For SQLite, use Node 24.16+ LTS or 26.1+.');
      if (example === 'jobs') console.log('Once running, GET http://127.0.0.1:4317/reports to see completed jobs.');
    } catch (error) {
      console.error(error.code === 'EEXIST' ? `Destination already exists: ${destination}` : `Could not create project: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
