import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../host/server.mjs';
import { cliFiles, createProject, starters } from '../host/new.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = join(root, 'hum');
const args = ['worker', 'site'];
const types = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.mp4': 'video/mp4',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.gz': 'application/gzip',
};
function manifest(name) {
  return readFileSync(join(root, 'site', name), 'utf8').trim().split('\n').flatMap(row => {
    const [dir, ...files] = row.trim().split(/\s+/);
    return files.map(file => join(dir, file));
  });
}
const assets = manifest('assets.files');

// Keep the hosted development and release paths usable without a Go SDK.
// All distribution inputs and app-specific embed links come from the same
// manifests as the standalone Pages publisher. Only named files may enter tar.
function archive(chapters, output) {
  const source = [...new Set([...cliFiles, ...manifest('source.files'), ...assets, ...chapters.map(slug => `site/src/book/${slug}.md`)])];
  for (const file of source) {
    const path = join(root, file);
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error(`Expected a regular source file: ${file}`);
  }
  for (const [file, target] of [
    ['site/src/counter.txt', '../../examples/counter/src/main.rt'], ['site/src/server.txt', '../../examples/server/src/main.rt'],
    ...starters.flatMap(([name, app]) => (app.embed ?? []).map(file => [`examples/${name}/src/${file}`, `../${file}`])),
  ]) {
    const path = join(root, file);
    if (realpathSync(dirname(path)) !== dirname(path) || readlinkSync(path) !== target) throw new Error(`Unexpected source link: ${file}`);
    source.push(file);
  }
  const env = {...process.env, COPYFILE_DISABLE:'1'};
  const files = [];
  const pack = (name, cwd, members) => {
    const file = `hum${name ? '-' + name : ''}.tar.gz`;
    execFileSync('tar', ['-czf', join(output, file), '--', ...members], {cwd, env});
    files.push('/' + file);
  };
  pack('', root, source);
  pack('cli', root, cliFiles);
  const temp = mkdtempSync(join(tmpdir(), 'hum-download-'));
  try {
    for (const [example, app] of starters) {
      if (app.archive) pack(app.archive, createProject(join(temp, app.archive), example), ['.']);
      if (app.native) {
        const name = app.native;
        const cwd = join(temp, name);
        execFileSync(command, ['new', '--native', ...(name === 'native' ? [] : [`--${name.slice(7)}`]), cwd], {env});
        pack(name, cwd, ['.']);
      }
    }
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
  return files;
}

function bundle(dir) {
  const output = resolve(dir);
  const frames = execFileSync(command, [...args, '--export'], {encoding:'utf8', maxBuffer:8 * 1024 * 1024, timeout:30000});
  const lines = frames.trimEnd().split('\n');
  JSON.parse(lines.pop());
  const pages = new Map(), chapters = [];
  for (const line of lines) {
    const fields = line.split('\t');
    const [file, title, description, html] = fields;
    const guide = /^docs\/([a-z-]+)\.html$/.exec(file);
    if (fields.length !== 4 || (!guide && file !== 'index.html') || !html || pages.has('/' + file)) throw new Error('Invalid site frame');
    if (guide) chapters.push(guide[1]);
    const base = guide ? '../assets/' : './assets/';
    const page = {title, description, args:[file], icon:base + 'mark.svg', stylesheet:base + 'site.css', script:base + 'site.js'};
    pages.set('/' + file, page);
    if (file.endsWith('index.html')) pages.set('/' + file.slice(0, -'index.html'.length), page);
  }
  mkdirSync(join(output, 'assets'), {recursive:true});
  for (const file of assets) copyFileSync(join(root, file), join(output, 'assets', basename(file)));
  const files = [...assets.map(file => '/assets/' + basename(file)), ...archive(chapters, output)];
  const routes = pathToFileURL(join(output, 'routes.json'));
  writeFileSync(routes, JSON.stringify({pages:[...pages], assets:files.map(path => [path, types[extname(path)]])}));
  return routes;
}

export function siteServer() {
  if (['HUM_KEYS', 'HUM_IDENTITY', 'HUM_AUTH_MODE', 'HUM_ACCOUNTS', 'HUM_MAIL_DIR', 'HUM_REDIS', 'HUM_REDIS_NAMESPACE', 'HUM_JOB_ROLE',
    'HUM_CORS_ORIGINS', 'HUM_STATIC_DIR', 'HUM_UPLOAD_DIR', 'HUM_S3', 'HUM_NATIVE_KEYS', 'HUM_NATIVE_SESSION_TTL', 'HUM_NATIVE_RATE_LIMIT',
    'HUM_NATIVE_TIMING', 'HUM_NATIVE_PG_BURST', 'HUM_NATIVE_LOGIN', 'HUM_NATIVE_SQLITE',
    'HUM_PAGE_SCRIPT', 'HUM_TRUST_TRACEPARENT', 'HUM_PRE_DRAIN_MS', 'HUM_MIGRATIONS_COMPAT'].some(k => process.env[k] !== undefined) ||
      Number(process.env.HUM_READERS ?? 0) !== 0 || Number(process.env.HUM_WRITERS ?? 1) !== 1 || Number(process.env.HUM_METRICS ?? 0) !== 0) {
    throw new Error('Configured HTTP services require an HTTP router.');
  }
  const dir = process.env.HUM_WATCH_DIR;
  const manifest = dir ? pathToFileURL(join(dir, 'routes.json')) : bundle(join(root, '.hum/site-live'));
  return createServer({command, args, manifest, instanceId:process.env.HUM_INSTANCE_ID, requestsPerMinute:process.env.HUM_REQUESTS_PER_MINUTE === undefined
    ? undefined : Number(process.env.HUM_REQUESTS_PER_MINUTE)});
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  if (process.argv[2] === '--bundle' && process.argv[3]) {
    bundle(process.argv[3]);
  } else if (process.argv[2] === '--serve') {
    const server = siteServer();
    process.once('SIGINT', server.drain);
    process.once('SIGTERM', server.drain);
    server.listen(Number(process.argv[3] ?? 4321), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));
  } else if (process.argv.length === 2) {
    execFileSync('bash', [join(root, 'site/build.sh')], {stdio:'inherit'});
  } else {
    throw new Error('Usage: node site/build.mjs [--bundle DIR | --serve [PORT]]');
  }
}
