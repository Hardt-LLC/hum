import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer, renderDocument } from '../host/server.mjs';
import { exportApp } from '../host/export.mjs';
import { cliFiles, createProject, template } from '../host/new.mjs';
import { exportDispatch } from './demo.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = join(root, 'hum');
const args = ['worker', 'site'];
const types = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.gz': 'application/gzip',
};
const assets = [
  'site.css', 'site.js', 'hummingbird.webp', 'mark.svg',
  'arrow-right.svg', 'arrow-up-right.svg', 'copy.svg', 'x.svg', 'magnifying-glass.svg', 'caret-down.svg',
  'geist.woff2', 'newsreader.woff2', 'newsreader-italic.woff2',
  'geist-license.txt', 'newsreader-license.txt', 'phosphor-license.txt',
];

const nativeStarters = ['native', 'native-server', 'native-api', 'native-sql', 'native-triage'];

// Distribute only named project files, never a checkout, build cache or secrets directory.
function archive(chapters, output) {
  const source = [
    ...template.flatMap(([dir, files]) => files.map(file => join(dir, file))),
    'README.md', 'package.json', 'package-lock.json', 'host/new.mjs', 'host/generate.mjs', 'install-hum.py',
    'host/generate-admin.mjs', 'host/generate-desk.mjs', 'host/admin.css', 'host/generate-query.mjs', 'host/ci.yml', 'tests/records.test.mjs',
    'host/native.files', 'host/new-native.sh', 'host/native.sh', 'host/native-ci.yml', 'tests/native-cli.sh',
    ...['counter', 'desk', 'server', 'api', 'gateway', 'ledger', 'native', 'jobs', 'dispatch', 'catalog', 'fieldnotes', 'relay', 'triage', 'oncall'].flatMap(app =>
      ['BUILD.bazel', 'src/main.rt'].map(file => `examples/${app}/${file}`)),
    'examples/relay/app.js', 'examples/triage/src/pages.rt', 'examples/triage/src/billing.rt',
    ...['counter', 'desk', 'server', 'gateway', 'dispatch', 'fieldnotes', 'relay', 'triage', 'oncall'].map(app => `examples/${app}/app.css`),
    ...['Dockerfile', '.dockerignore', 'bench.sh', 'client/main.go', 'client/main_test.go', 'gin/go.mod', 'gin/go.sum',
      'gin/main.go', 'axum/Cargo.toml', 'axum/Cargo.lock', 'axum/src/main.rs'].map(file => `bench/http/${file}`),
    ...['Dockerfile', 'bench.sh', 'client.mjs', 'client.test.mjs', 'regression.mjs', 'regression.test.mjs', 'rows.mjs',
      'app/BUILD.bazel', 'app/src/main.rt', 'authenticated.sh', 'gin/go.mod', 'gin/connector/main.go', 'gin/connector/main_test.go',
      'gin/go.sum', 'gin/main.go', 'axum/Cargo.toml', 'axum/Cargo.lock', 'axum/src/main.rs'].map(file => `bench/service/${file}`),
    'examples/desk/src/screen.rt', 'bench/routes/BUILD.bazel', 'bench/routes/src/main.rt', 'tests/serve.mjs',
    'bench/service/codec/BUILD.bazel', 'bench/service/codec/src/main.rt',
    ...['Dockerfile', 'bench.sh', 'driver.mjs', 'driver.test.mjs', 'evidence.jq', 'pg_hba.conf', 'app/BUILD.bazel', 'app/src/main.rt'].map(file => `bench/batch/${file}`),
    ...['app/BUILD.bazel', 'app/src/main.rt', 'run.sh', 'drill.mjs', 'postgres.sh', 'postgres.mjs', 'failover.sh'].map(file => `bench/reliability/${file}`),
    ...['auth', 'board', 'browser', 'catalog', 'export', 'fieldnotes', 'files', 'gateway', 'generate', 'http', 'ledger', 'live', 'new', 'operations', 'policy', 'release', 'security', 'tools',
      'service', 'site', 'sql', 'state', 'store', 'streams', 'watch', 'dispatch', 'identity', 'jobs', 'native', 'postgres', 'redis',
      'package', 'pg-tunnel', 'relay', 'relay-browser', 's3', 'triage', 'triage-browser', 'visits', 'oncall', 'oncall-browser'].map(name => `tests/${name}.test.mjs`),
    'site/build.mjs', 'site/demo.mjs', 'site/dispatch.js', 'site/dispatch-worker.js', 'site/BUILD.bazel', ...assets.map(file => `site/assets/${file}`),
    ...['main', 'home', 'docs', 'book', 'prose', 'listing'].map(name => `site/src/${name}.rt`),
    ...chapters.map(slug => `site/src/book/${slug}.md`),
  ];
  for (const file of source) {
    if (!lstatSync(join(root, file)).isFile()) throw new Error(`Expected a regular file: ${file}`);
  }
  for (const [file, target] of [
    ['site/src/counter.txt', '../../examples/counter/src/main.rt'],
    ['site/src/server.txt', '../../examples/server/src/main.rt'],
    ['examples/server/src/app.css', '../app.css'],
    ['examples/dispatch/src/app.css', '../app.css'],
    ['examples/triage/src/app.css', '../app.css'],
  ]) {
    if (readlinkSync(join(root, file)) !== target) throw new Error(`Unexpected source link: ${file}`);
    source.push(file);
  }
  const env = { ...process.env, COPYFILE_DISABLE: '1' };
  execFileSync('tar', ['-czf', join(output, 'hum.tar.gz'), ...source], {cwd: root, env});
  execFileSync('tar', ['-czf', join(output, 'hum-cli.tar.gz'), '--', ...cliFiles], {cwd: root, env});
  const temp = mkdtempSync(join(tmpdir(), 'hum-download-'));
  try {
    for (const name of nativeStarters) {
      const cwd = join(temp, name);
      execFileSync(command, ['new', ...name.split('-').map(part => `--${part}`), cwd], {env});
      execFileSync('tar', ['-czf', join(output, `hum-${name}.tar.gz`), '.'], {cwd, env});
    }
    for (const [name, example] of [['starter', 'counter'], ['server', 'server'], ['api', 'api'], ['sql', 'dispatch'], ['jobs', 'jobs'], ['fieldnotes', 'fieldnotes'], ['relay', 'relay'], ['triage', 'triage'], ['oncall', 'oncall']]) {
      const cwd = createProject(join(temp, name), example);
      execFileSync('tar', ['-czf', join(output, `hum-${name}.tar.gz`), '.'], {cwd, env});
    }
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

function build(bundleDir) {
  const frames = execFileSync(command, [...args, '--export'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
  const lines = frames.trimEnd().split('\n');
  const index = JSON.parse(lines.pop());
  // The starter archive runs tar from a different working directory.
  const output = bundleDir ? resolve(bundleDir) : join(root, '.hum/site');
  if (!bundleDir) {
    rmSync(output, { recursive: true, force: true });
    mkdirSync(join(output, 'docs'), { recursive: true });
  }
  mkdirSync(join(output, 'assets'), {recursive: true});
  for (const file of assets) copyFileSync(join(root, 'site/assets', file), join(output, 'assets', file));
  if (!bundleDir) {
    writeFileSync(join(output, 'assets/docs.js'), `import { setupSearch } from './site.js';\nsetupSearch(${JSON.stringify(index)});\n`);
  }

  const pages = new Map();
  const chapters = [];
  for (const line of lines) {
    const [file, title, description, html] = line.split('\t');
    const guide = /^docs\/([a-z-]+)\.html$/.exec(file);
    if ((!guide && file !== 'index.html') || !html || pages.has('/' + file)) throw new Error('Invalid site frame');
    if (guide) chapters.push(guide[1]);
    const base = guide ? '../assets/' : './assets/';
    const page = { title, description, args: [file], icon: base + 'mark.svg', stylesheet: base + 'site.css', script: base + 'site.js' };
    if (!bundleDir) {
      if (guide) page.script = base + 'docs.js';
      page.canonical = 'https://hardt-llc.github.io/hum/' + file.replace(/\bindex\.html$/, '');
      page.preview = 'https://hardt-llc.github.io/hum/assets/hummingbird.webp';
      writeFileSync(join(output, file), renderDocument(page, html));
    }
    pages.set('/' + file, page);
    if (file.endsWith('index.html')) pages.set('/' + file.slice(0, -'index.html'.length), page);
  }
  archive(chapters, output);
  if (!bundleDir) {
    console.log(`Rendered the Hum overview and ${chapters.length} guides in .hum/site/`);
    return;
  }
  const files = [...assets.map(name => '/assets/' + name), '/hum.tar.gz', '/hum-starter.tar.gz', '/hum-server.tar.gz',
    '/hum-api.tar.gz', '/hum-sql.tar.gz', '/hum-jobs.tar.gz', '/hum-fieldnotes.tar.gz', '/hum-relay.tar.gz', '/hum-triage.tar.gz', '/hum-oncall.tar.gz',
    ...nativeStarters.map(name => `/hum-${name}.tar.gz`), '/hum-cli.tar.gz'];
  const manifest = pathToFileURL(join(output, 'routes.json'));
  writeFileSync(manifest, JSON.stringify({pages: [...pages], assets: files.map(path => [path, types[extname(path)]])}));
  return manifest;
}

export function siteServer() {
  if (['HUM_KEYS', 'HUM_IDENTITY', 'HUM_AUTH_MODE', 'HUM_ACCOUNTS', 'HUM_MAIL_DIR', 'HUM_REDIS', 'HUM_REDIS_NAMESPACE', 'HUM_JOB_ROLE',
    'HUM_CORS_ORIGINS', 'HUM_STATIC_DIR', 'HUM_UPLOAD_DIR', 'HUM_S3', 'HUM_NATIVE_KEYS', 'HUM_NATIVE_SESSION_TTL', 'HUM_NATIVE_RATE_LIMIT',
    'HUM_PAGE_SCRIPT', 'HUM_TRUST_TRACEPARENT', 'HUM_PRE_DRAIN_MS', 'HUM_MIGRATIONS_COMPAT'].some(k => process.env[k] !== undefined) ||
      Number(process.env.HUM_READERS ?? 0) !== 0 || Number(process.env.HUM_WRITERS ?? 1) !== 1 || Number(process.env.HUM_METRICS ?? 0) !== 0) {
    throw new Error('Configured HTTP services require an HTTP router.');
  }
  const dir = process.env.HUM_WATCH_DIR;
  const manifest = dir ? pathToFileURL(join(dir, 'routes.json')) : build(join(root, '.hum/site-live'));
  return createServer({command, args, manifest, instanceId: process.env.HUM_INSTANCE_ID, requestsPerMinute: process.env.HUM_REQUESTS_PER_MINUTE === undefined
    ? undefined : Number(process.env.HUM_REQUESTS_PER_MINUTE)});
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  if (process.argv[2] === '--bundle' && process.argv[3]) {
    build(process.argv[3]);
  } else if (process.argv[2] === '--serve') {
    const server = siteServer();
    process.once('SIGINT', server.drain);
    process.once('SIGTERM', server.drain);
    server.listen(Number(process.argv[3] ?? 4321), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));
  } else {
    build();
    await exportApp('examples/counter', 'Counter · Hum');
    await exportApp('examples/desk', 'Release checklist · Hum');
    await exportDispatch();
  }
}
