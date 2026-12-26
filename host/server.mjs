import { randomBytes } from 'node:crypto';
import { constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { open as openFile, readFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAccess } from './auth.mjs';
import { accountFile } from './accounts.mjs';
import { assetGuard, readAssetSync } from './files.mjs';
import { createRedis } from './redis.mjs';
import { loadMigrationCompat } from './database.mjs';
import { createOperations } from './operations.mjs';
import { createSecurity } from './security.mjs';
import { createStreams } from './streams.mjs';
import { httpApplication, requestType } from './http.mjs';
import { createPolicy } from './policy.mjs';
import { Worker, error, eventLine } from './worker.mjs';

const client = new URL('../web/hum.js', import.meta.url);
const htmlEscape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const pageCsp = csp.replace("script-src 'self'", "script-src 'none'").replace("form-action 'none'", "form-action 'self'");
const routes = new Map([
  ['/hum.js', 'GET'], ['/app.css', 'GET'], ['/_hum', 'POST'], ['/_hum/close', 'POST'],
]);

function send(res, status, type, body) {
  if (!res.destroyed) res.writeHead(status, {'Content-Type': `${type}; charset=utf-8`}).end(body);
}

// Only the shell is host-owned. Both static output and live responses use the
// fragment from the app's Session, without interpreting it as a template.
export function renderDocument({title = 'Hum', lang = 'en', description, icon, stylesheet, script, nonce, browser, canonical, preview, actor, get}, html, token) {
  let meta = description ? `<meta name="description" content="${htmlEscape(description)}">` : '';
  if (canonical) {
    meta += `<link rel="canonical" href="${htmlEscape(canonical)}">`;
    for (const [key, value] of Object.entries({title, description, type: 'website', url: canonical, image: preview})) {
      if (value) meta += `<meta property="og:${key}" content="${htmlEscape(value)}">`;
    }
  }
  const style = stylesheet ? `<link rel="stylesheet" href="${htmlEscape(stylesheet)}">` : '';
  const session = token ? ` data-hum-session="${token}" data-hum-revision="0"` : '';
  const visit = actor ? ` data-hum-actor="${htmlEscape(actor)}"${get ? ' data-hum-get' : ''}` : '';
  const runtime = token || browser ? `<p id="hum-error" role="alert" hidden></p><script type="module" src="${browser ? './local.js' : '/hum.js'}"></script>` : '';
  const client = script ? `<script type="module" src="${htmlEscape(script)}"${nonce ? ` nonce="${nonce}"` : ''}></script>` : '';
  return `<!doctype html><html lang="${htmlEscape(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(title)}</title>${meta}<link rel="icon" href="${htmlEscape(icon ?? 'data:,')}">${style}</head><body><div id="hum-root"${session}${visit}>${html}</div>${runtime}${client}</body></html>`;
}

export function createServer({ command, args = [], css, title = 'Hum', lang = 'en', proxy, log, instanceId, preview,
  manifest, database, migrationsCompat, readers = 0, writers = 1, keys, identity, accounts, authMode, mailDir, sessionSeconds, redis, redisNamespace, jobRole,
  corsOrigins, requestsPerMinute, metrics = false, trustTraceparent = false, otlpTracesUrl, staticDir, uploadDir, s3, pageScript,
  maxSessions = 32, maxPerUser = proxy ? 6 : maxSessions, idleTimeoutMs = 15 * 60_000,
  frameTimeoutMs = 30_000, shutdownTimeoutMs = 15_000, preDrainMs = 0, workerEnv = proxy ? {} : undefined }) {
  if (typeof command !== 'string' || !command || command.includes('\0') || !Array.isArray(args) ||
      !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) throw new TypeError('Expected executable and argv.');
  for (const n of [maxSessions, maxPerUser, idleTimeoutMs, frameTimeoutMs, shutdownTimeoutMs])
    if (!Number.isInteger(n) || n < 1 || n > 0x7fffffff) throw new RangeError('Invalid session limit or timeout.');
  if (!Number.isInteger(preDrainMs) || preDrainMs < 0 || preDrainMs > 60_000)
    throw error(400, 'Expected a pre-drain grace period of 0 to 60000 milliseconds (HUM_PRE_DRAIN_MS).');
  if (!Number.isInteger(readers) || readers < 0 || readers > 8) throw new RangeError('Expected 0 to 8 read workers.');
  if (!Number.isInteger(writers) || writers < 1 || writers > 8) throw new RangeError('Expected 1 to 8 write workers.');
  if (accounts !== undefined) accounts = accountFile(accounts);
  // Read once at startup. The URL never selects a path; changed bytes take
  // effect only on a new server, including a successful watched rebuild.
  const guardAsset = (css || pageScript) && assetGuard({keys, identity, accounts, s3});
  let moduleBytes;
  if (pageScript !== undefined) {
    if (!isAbsolute(pageScript) || !lstatSync(pageScript).isFile()) throw new TypeError('Expected an absolute, regular page module.');
    moduleBytes = readAssetSync(pageScript, guardAsset);
  }
  const policy = proxy === undefined ? null : createPolicy({requestsPerMinute, ...proxy});
  if (typeof trustTraceparent !== 'boolean' || (trustTraceparent && (!policy || (typeof log !== 'function' && otlpTracesUrl === undefined))))
    throw new TypeError('Trusting traceparent requires an authenticated proxy and request logging or OTLP export.');
  function services() {
    const shared = redis === undefined && redisNamespace === undefined ? null : createRedis(redis, redisNamespace);
    if (jobRole !== undefined && (!shared || !['producer', 'consumer', 'both'].includes(jobRole)))
      throw new TypeError('Expected a Redis job role: producer, consumer or both.');
    if (mailDir !== undefined && accounts === undefined) throw new TypeError('HUM_MAIL_DIR requires HUM_ACCOUNTS.');
    const access = keys === undefined && identity === undefined && accounts === undefined && authMode === undefined ? null :
      createAccess({keys, identity, accounts, authMode, mailDir, staticDir, uploadDir, origin: policy?.origin, secure: !!policy, sessionSeconds, maxSessions, maxPerUser, shared});
    return {access, shared};
  }
  const reviewedMigrations = loadMigrationCompat(migrationsCompat);
  const sessions = new Map();
  const operations = createOperations({metrics, log, sessions, otlpTracesUrl, instanceId, saturation: () => app.saturation(),
    dependencies: () => ({...health.snapshot(), recoveryCounts, lastHealthy})});
  const initial = services();
  const pageKey = pageScript && (proxy?.secret ?? randomBytes(32));
  let streams = createStreams();
  // The build supplies exact routes and worker arguments. A request path is
  // only ever a lookup key, never a filename or a command-line argument.
  const bundle = manifest && JSON.parse(readFileSync(manifest, 'utf8'));
  const pages = new Map(bundle?.pages ?? [['/', {title, lang, stylesheet: css ? '/app.css' : undefined}]]);
  const assets = new Map();
  for (const [path, type] of bundle?.assets ?? []) {
    assets.set(path, {file: new URL('.' + path, manifest), type});
  }
  const workerOptions = {command, args, idleTimeoutMs, frameTimeoutMs, env: workerEnv, quiet: !!policy};
  // Release files are immutable. Local development picks up edits on reload.
  const jsBytes = policy && readFileSync(client);
  const cssBytes = policy && css && readAssetSync(css, guardAsset);
  async function stylesheet() {
    if (cssBytes) return cssBytes;
    if (!guardAsset) return readFile(css);
    const file = await openFile(css, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({bigint:true});
      if (!stat.isFile()) throw error(503, 'Expected a regular stylesheet.');
      guardAsset(stat, true);
      return await file.readFile();
    } finally { await file.close(); }
  }
  const counters = () => ({attempts:0, failures:0, recoveries:0});
  const recoveryCounts = {pool:counters()};
  if (initial.shared) recoveryCounts.redis = counters();
  let health, storage, lastHealthy = 0;
  const security = createSecurity({policy, access:initial.access, corsOrigins, requestsPerMinute, pageScript,
    onAuthenticated: trustTraceparent ? operations.continueTrace : undefined});
  const counts = new Map();
  const workers = new Set();
  const requiresHttp = initial.shared || initial.access || reviewedMigrations !== undefined || readers || writers > 1 || staticDir || uploadDir || s3 !== undefined || metrics || corsOrigins?.length || pageScript;
  let draining, closing = false, closed = false, probe, app, retry, recovery, ready = !requiresHttp;

  function stopAll() {
    for (const worker of workers) worker.stop();
  }
  function killAll() {
    for (const worker of workers) worker.signal('SIGKILL');
  }
  function startWorker(options) {
    const worker = new Worker(options);
    if (!workers.size) process.once('exit', killAll);
    workers.add(worker);
    worker.closed.then(() => {
      workers.delete(worker);
      if (!workers.size) process.off('exit', killAll);
    });
    return worker;
  }
  function watchDisconnect(res, worker) {
    res.once('close', () => { if (!res.writableFinished) worker.stop(); });
  }

  async function open(user, res, page) {
    const count = counts.get(user) ?? 0;
    if (policy && count >= maxPerUser) throw error(429, 'Too many open pages. Close another tab and reload.');
    if (sessions.size >= maxSessions) throw error(503, 'Session limit reached. Try again later.');
    const token = randomBytes(24).toString('base64url');
    const worker = startWorker(page.args ? {...workerOptions, args: [...args, ...page.args]} : workerOptions);
    sessions.set(token, {user, worker, busy: false, retiring: false});
    counts.set(user, count + 1);
    // Charge both quotas until the process has really exited, including on
    // spawn failure, idle expiry and client disconnect during the first frame.
    worker.closed.then(() => {
      sessions.delete(token);
      const remaining = counts.get(user) - 1;
      if (remaining) counts.set(user, remaining); else counts.delete(user);
      log?.({event: 'session_closed', sessions: sessions.size, instanceId});
    });
    watchDisconnect(res, worker);
    const html = await worker.firstFrame();
    send(res, 200, 'text/html', renderDocument(page, html, token));
  }

  function admit(res, user) {
    const retry = security.admit(user);
    if (retry) {
      res?.setHeader('Retry-After', retry);
      throw error(429, 'Too many requests. Try again later.');
    }
  }

  // Withdraw pending probe responses without interrupting a SQL lane or Redis PING.
  // Retain waiters only while the underlying check is active, not for the host lifetime.
  const readinessWaiters = new Set();
  function checkHealth() {
    return new Promise((resolve, reject) => {
      readinessWaiters.add(resolve);
      health.ready().then(resolve, reject).finally(() => readinessWaiters.delete(resolve));
    });
  }

  async function route(req, res, path, check, trace) {
    if (check) {
      if (app) requestType(req);
      const ok = path === '/healthz' || (ready && !draining && (!app || await checkHealth()) && !draining);
      if (ok && path === '/readyz') lastHealthy = Date.now() / 1000;
      return send(res, ok ? 200 : 503, 'text/plain', ok ? 'ok' : 'unavailable');
    }
    if (closing) throw error(503, 'Service is shutting down.');
    const user = security.authorize(req, res, path, !!app, trace);
    if (user === null) return; // The CORS preflight has already been answered.
    const script = moduleBytes && path === '/app.js';
    if (streams.isUpgrade(res) && (!app || req.method !== 'GET' || path.startsWith('/_hum/') || path === '/app.css' || script))
      throw error(400, 'Upgrade denied.');
    if (!ready) throw error(503, 'Application unavailable.');
    if (app) {
      const type = requestType(req);
      if (path === '/healthz' || path === '/readyz') throw error(404, 'Not found.');
      if (path === '/app.css' || script) {
        if (!script && !css) throw error(404, 'Not found.');
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          throw error(405, 'Method not allowed.');
        }
        if (script) return send(res, 200, 'text/javascript', req.method === 'HEAD' ? undefined : moduleBytes);
        return send(res, 200, 'text/css', req.method === 'HEAD' ? undefined : await stylesheet());
      }
      return app.serve(req, res, user, type, path, trace);
    }
    const page = pages.get(path);
    const asset = assets.get(path);
    if (!page && !asset && pages.has(path + '/') && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(308, {Location: path + '/'}).end();
      return;
    }
    if ((page || asset) && req.method === 'HEAD') {
      res.writeHead(200, {'Content-Type': asset?.type ?? 'text/html; charset=utf-8'}).end();
      return;
    }
    const method = page || asset ? 'GET' : routes.get(path);
    if (!method || (path === '/app.css' && !css)) throw error(404, 'Not found.');
    if (req.method !== method) { res.setHeader('Allow', method); throw error(405, 'Method not allowed.'); }
    if (asset) {
      const bytes = await readFile(asset.file);
      res.writeHead(200, {'Content-Type': asset.type}).end(bytes);
      return;
    }
    if (path === '/hum.js') return send(res, 200, 'text/javascript', jsBytes ?? await readFile(client));
    if (path === '/app.css') return send(res, 200, 'text/css', await stylesheet());
    if (path !== '/_hum/close') admit(res, user);
    if (page) return open(user, res, page);

    const session = sessions.get(req.headers['x-hum-session']);
    if (!session || session.user !== user || session.retiring || session.worker.stopped)
      throw error(410, 'Session expired. Reload the page.');
    const {worker} = session;
    if (path === '/_hum/close') {
      if ('transfer-encoding' in req.headers || Number(req.headers['content-length'] ?? 0) !== 0)
        throw error(400, 'Closing a session requires an empty body.');
      // A pagehide may race an already accepted event. Let it finish, but
      // reject any new messages immediately, even during process teardown.
      session.retiring = true;
      if (!session.busy) worker.stop();
      await worker.closed;
      res.writeHead(204).end();
      return;
    }
    if (session.busy) throw error(429, 'An event is already in progress.');
    session.busy = true;
    watchDisconnect(res, worker);
    try {
      const line = await eventLine(req);
      const {status, revision, html} = await worker.exchange(line);
      send(res, status === 'ok' ? 200 : 409, 'application/json', JSON.stringify({revision, html}));
    } finally {
      session.busy = false;
      if (session.retiring) worker.stop();
    }
  }

  function dispatch(req, res) {
    const path = req.url.split('?', 1)[0];
    security.headers(res);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('Referrer-Policy', 'no-referrer');
    const check = !streams.isUpgrade(res) && req.method === 'GET' && (path === '/healthz' || path === '/readyz') &&
      (req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1');
    const trace = check ? null : operations.start(req, res, path, app ? 'http' : routes.has(path) ? path : 'other');
    route(req, res, path, check, trace).catch(e => {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.shouldKeepAlive = false;
      const status = e.status ?? 500;
      const message = e.status ? e.message : 'Internal server error.';
      if (!app && pages.has(path) && req.headers.accept?.includes('text/html')) {
        const body = `<main><h1>${status}</h1><p>${htmlEscape(message)}</p><a href="${htmlEscape(path)}">Try again</a></main>`;
        return send(res, status, 'text/html', renderDocument({title, lang}, body));
      }
      send(res, status, 'application/json', JSON.stringify({error: message}));
    });
  }
  const server = httpServer({requestTimeout: 30_000, headersTimeout: 15_000, connectionsCheckingInterval: 5000}, dispatch);
  server.on('upgrade', (req, socket, head) => streams.upgrade(req, socket, head, dispatch));
  server.maxHeadersCount = 0; // Inspect duplicates even at the end; Node's byte cap still applies.
  server.maxConnections = 128;
  server.once('close', () => { closed = true; clearTimeout(retry); storage?.close(); if (!draining) stopAll(); });

  // Only preflight dependencies, never application exchanges. A dead pool's
  // replacement takes precedence over reconnecting its Redis socket.
  function recover(dependency, restore, current, ceiling = 500) {
    if (draining || closed || !current()) return;
    clearTimeout(retry);
    retry = setTimeout(() => {
      if (draining || closed || !current()) return;
      const counts = recoveryCounts[dependency];
      counts.attempts++;
      recovery = restore().then(() => {
        counts.recoveries++;
        if (!draining && !closed && app.available) lastHealthy = Date.now() / 1000;
      }, () => {
        counts.failures++;
        recover(dependency, restore, current, Math.min(10_000, ceiling * 2));
      });
    }, ceiling * (1 + Math.random()) / 2).unref(); // Jitter even the first and capped retries across replicas.
  }

  async function detect(previous) {
    if (draining || closed) throw error(503, 'Service is shutting down.');
    if (!previous) ready = false;
    const streamSet = previous ? createStreams() : streams;
    const group = [];
    function spawn(options) {
      if (draining || closed) throw error(503, 'Service is shutting down.');
      const worker = startWorker(options);
      group.push(worker);
      return worker;
    }
    const launch = () => spawn({...workerOptions, quiet: !!policy || !!log || !process.stderr.isTTY});
    // Never silently replace a missing or rotated local database with an empty one.
    storage?.check();
    const worker = launch();
    let installed = false;
    try {
      const mode = await worker.probe();
      if (draining || closed) throw error(503, 'Service is shutting down.');
      if (previous && (mode !== 'http' || !worker.sameProtocol(previous))) throw error(503, 'HTTP worker protocol changed.');
      // Inspect the actual SQL worker before the engine can start scheduling
      // exchanges. No HTTP inspection endpoint or second build is involved.
      if (preview) {
        if (!worker.migrations || worker.jobs || database !== ':memory:')
          throw error(503, 'Preview requires an in-memory SQL router without scheduled jobs.');
        preview.routes(await worker.exchange('PREVIEW_ROUTES\n', bytes => JSON.parse(bytes.toString('utf8'))));
      }
      if (reviewedMigrations !== undefined && !worker.migrations) throw error(503, 'HUM_MIGRATIONS_COMPAT requires a SQL application.');
      const {shared, access} = previous && (initial.shared || initial.access?.open) ? services() : initial;
      if (mode === 'http') {
        if (shared) {
          if ((!access || jobRole) && !worker.jobs) throw error(503, 'Redis requires HTTP sessions or a job router.');
          if (worker.jobs === 'local') throw error(503, 'Rebuild the job application before enabling Redis dispatch.');
          if (worker.jobs && !/^postgres(?:ql)?:\/\//i.test(database)) throw error(503, 'Shared jobs require PostgreSQL.');
          worker.closed.then(shared.close);
          // Redis holds no worker or SQL state. Replace just its connection,
          // including for volatile applications whose worker must not restart.
          const reconnect = () => shared.connect(() => {
            if (installed) recover('redis', reconnect, () => !worker.stopped);
          });
          await reconnect();
          if (worker.stopped) { shared.close(); throw error(503, 'Application unavailable.'); }
        }
        let dependencies;
        const candidate = await httpApplication(worker, (reply, nonce, actor, get) => renderDocument({title: reply.title || title, lang,
          stylesheet: css ? '/app.css' : undefined, script: nonce ? '/app.js' : undefined, nonce, actor, get}, reply.body), pageCsp,
          {database, preview, reviewedMigrations, expectedFiles:storage?.files, readers, writers, startPeer:launch, startWorker:spawn, access, shared, jobRole, staticDir, uploadDir, s3, mailDir, keys, identity, accounts,
            streams:streamSet, operations, admit, css, pageScript, pageKey, observeDependencies: value => { dependencies = value; }});
        const durable = (worker.migrations || worker.stored) && database && database !== ':memory:';
        const local = candidate.files.database || candidate.files.accounts;
        const pin = durable && !previous && local
          ? (await import('./sqlite-file.mjs')).pinStorage : undefined;
        if (draining || closed || !candidate.available) throw error(503, 'Application unavailable.');
        if (pin) storage = pin(candidate.files);
        else storage?.check();
        worker.closed.then(async () => {
          streamSet.close();
          if (!durable || (local && !storage) || draining || closed) return;
          // A disconnect can precede the end of sibling workers or SQL sessions.
          // An unsuccessful finalization is not a commit receipt or a retry signal.
          await Promise.allSettled([candidate.settled(), ...group.map(w => w.closed)]);
          recover('pool', () => detect(worker), () => app === candidate);
        });
        app = candidate; health = dependencies; streams = streamSet; installed = true;
      } else if (requiresHttp) {
        throw error(503, 'Configured HTTP services require an HTTP router.');
      }
      ready = true;
      lastHealthy = Date.now() / 1000;
      return mode;
    } finally {
      if (!installed) {
        for (const child of group) child.stop();
        await Promise.all(group.map(child => child.closed));
      }
    }
  }
  // Initial probe calls share the original startup outcome, including failure.
  server.probe = () => probe ??= detect();
  async function shutdown() {
    for (const withdraw of readinessWaiters) withdraw(false);
    readinessWaiters.clear();
    log?.({event: 'draining', sessions: sessions.size, instanceId});
    clearTimeout(retry);
    app?.stopScheduling();
    // Only a serving listener needs time for routing changes to propagate.
    if (preDrainMs && server.listening && ready) await new Promise(resolve => setTimeout(resolve, preDrainMs));
    closing = true;
    streams.close();
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      stopAll();
    }, shutdownTimeoutMs).unref();
    try {
      await new Promise(resolve => server.close(resolve));
      const flushed = operations.flush(shutdownTimeoutMs);
      try { await app?.settled(); }
      finally {
        stopAll(); // Also cancels an initial probe that never acquired a listener.
        await Promise.all([probe?.catch(() => {}), recovery, flushed, ...Array.from(workers, worker => worker.closed)]);
      }
    } finally { clearTimeout(deadline); }
  }
  server.drain = () => {
    if (!draining) {
      const {promise, resolve} = Promise.withResolvers();
      draining = promise; // Withdraw readiness before any callback; repeated stops share one deadline.
      resolve(shutdown());
    }
    return draining;
  };
  return server;
}

async function main(argv) {
  for (const name of ['HUM_NATIVE_KEYS', 'HUM_NATIVE_SESSION_TTL', 'HUM_NATIVE_RATE_LIMIT', 'HUM_NATIVE_TIMING', 'HUM_NATIVE_PG_BURST', 'HUM_NATIVE_SQLITE', 'HUM_NATIVE_LOGIN']) {
    if (process.env[name] !== undefined) throw error(400, `${name} is for the native server, not the Node host.`);
  }
  const sep = argv.indexOf('--');
  if (sep < 0 || !argv[sep + 1]) throw error(400, 'Usage: node host/server.mjs [--production] [--port N] [--title TEXT] [--css FILE] [--lang LANG] -- COMMAND [ARGS...]');
  const {values} = parseArgs({args: argv.slice(0, sep), options: {
    port: {type: 'string', default: '4317'}, css: {type: 'string'}, title: {type: 'string'}, lang: {type: 'string'},
    production: {type: 'boolean', default: false},
    database: {type: 'string'},
  }});
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw error(400, 'Invalid port.');
  const {production, port, ...options} = values;
  options.database = process.env.HUM_DATABASE ?? options.database ?? (production ? '/var/lib/hum/app.sqlite' : undefined);
  options.migrationsCompat = process.env.HUM_MIGRATIONS_COMPAT;
  options.instanceId = process.env.HUM_INSTANCE_ID;
  options.readers = Number(process.env.HUM_READERS ?? 0);
  options.writers = Number(process.env.HUM_WRITERS ?? 1);
  const grace = process.env.HUM_PRE_DRAIN_MS;
  if (grace !== undefined) options.preDrainMs = /^\d+$/.test(grace) ? Number(grace) : NaN;
  options.accounts = process.env.HUM_ACCOUNTS;
  options.authMode = process.env.HUM_AUTH_MODE;
  options.mailDir = process.env.HUM_MAIL_DIR;
  options.redis = process.env.HUM_REDIS;
  options.redisNamespace = process.env.HUM_REDIS_NAMESPACE;
  options.jobRole = process.env.HUM_JOB_ROLE;
  options.keys = process.env.HUM_KEYS;
  options.identity = process.env.HUM_IDENTITY;
  options.staticDir = process.env.HUM_STATIC_DIR;
  options.uploadDir = process.env.HUM_UPLOAD_DIR;
  options.s3 = process.env.HUM_S3;
  if (!production) options.pageScript = process.env.HUM_PAGE_SCRIPT;
  options.corsOrigins = process.env.HUM_CORS_ORIGINS?.split(',').map(value => value.trim());
  if (process.env.HUM_REQUESTS_PER_MINUTE !== undefined) options.requestsPerMinute = Number(process.env.HUM_REQUESTS_PER_MINUTE);
  for (const name of ['HUM_LOG', 'HUM_METRICS', 'HUM_TRUST_TRACEPARENT']) {
    if (process.env[name] !== undefined && !/^[01]$/.test(process.env[name])) throw error(400, `Expected 0 or 1 for ${name}.`);
  }
  options.metrics = process.env.HUM_METRICS === '1';
  options.otlpTracesUrl = process.env.HUM_OTLP_TRACES_URL || undefined;
  options.trustTraceparent = process.env.HUM_TRUST_TRACEPARENT === '1';
  if (production || process.env.HUM_LOG === '1') options.log = entry => console.log(JSON.stringify({time: new Date().toISOString(), ...entry}));
  if (process.env.HUM_SESSION_SECONDS !== undefined) options.sessionSeconds = Number(process.env.HUM_SESSION_SECONDS);
  if (production) {
    const manifest = new URL('../web/routes.json', import.meta.url);
    const script = new URL('../web/app.js', import.meta.url);
    if (existsSync(script)) options.pageScript = script.pathname;
    if (existsSync(manifest)) options.manifest = manifest;
    const env = process.env;
    const limit = name => env[name] === undefined ? undefined : Number(env[name]);
    const secret = await readFile('/run/secrets/hum_proxy', 'utf8');
    options.proxy = {origin: env.HUM_ORIGIN, secret: secret.replace(/\r?\n$/, '')};
    options.maxSessions = limit('HUM_MAX_SESSIONS');
    options.maxPerUser = limit('HUM_MAX_PER_USER');
    options.frameTimeoutMs = limit('HUM_FRAME_TIMEOUT_MS');
    options.idleTimeoutMs = limit('HUM_IDLE_TIMEOUT_MS');
  }
  const server = createServer({...options, command: argv[sep + 1], args: argv.slice(sep + 2)});
  let stopping = false;
  function stop() { stopping = true; return server.drain(); }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('error', () => { console.error('HTTP listener unavailable.'); process.exitCode = 1; stop(); });
  try {
    await server.probe();
    if (stopping) return;
    server.listen(Number(port), production ? '0.0.0.0' : '127.0.0.1', () => {
      if (options.log) options.log({event: 'ready', port: server.address().port, instanceId:options.instanceId});
      else console.log(`http://127.0.0.1:${server.address().port}`);
    });
  } catch (e) {
    if (!stopping) { await stop(); throw e; }
  }
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  main(process.argv.slice(2)).catch(err => { console.error(err.status ? err.message : 'Could not start Hum server.'); process.exitCode = 1; });
}
