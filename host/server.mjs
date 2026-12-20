import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPolicy } from './policy.mjs';
import { Worker, error, eventLine } from './worker.mjs';

const client = new URL('../web/hum.js', import.meta.url);
const htmlEscape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const routes = new Map([
  ['/hum.js', 'GET'], ['/app.css', 'GET'], ['/_hum', 'POST'], ['/_hum/close', 'POST'],
]);

function send(res, status, type, body) {
  if (!res.destroyed) res.writeHead(status, {'Content-Type': `${type}; charset=utf-8`}).end(body);
}

function localRequest(req) {
  const host = req.headers.host?.toLowerCase();
  const match = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(host);
  return match && Number(match[1] ?? 80) === req.socket.localPort &&
    (!('origin' in req.headers) || req.headers.origin === new URL(`http://${host}`).origin) &&
    req.headers['sec-fetch-site'] !== 'cross-site';
}

// Only the shell is host-owned. Both static output and live responses use the
// fragment from the app's Session, without interpreting it as a template.
export function renderDocument({title = 'Hum', lang = 'en', description, icon, stylesheet, script, browser, canonical, preview}, html, token) {
  let meta = description ? `<meta name="description" content="${htmlEscape(description)}">` : '';
  if (canonical) {
    meta += `<link rel="canonical" href="${htmlEscape(canonical)}">`;
    for (const [key, value] of Object.entries({title, description, type: 'website', url: canonical, image: preview})) {
      if (value) meta += `<meta property="og:${key}" content="${htmlEscape(value)}">`;
    }
  }
  const style = stylesheet ? `<link rel="stylesheet" href="${htmlEscape(stylesheet)}">` : '';
  const session = token ? ` data-hum-session="${token}" data-hum-revision="0"` : '';
  const runtime = token || browser ? `<p id="hum-error" role="alert" hidden></p><script type="module" src="${browser ? './local.js' : '/hum.js'}"></script>` : '';
  const client = script ? `<script type="module" src="${htmlEscape(script)}"></script>` : '';
  return `<!doctype html><html lang="${htmlEscape(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(title)}</title>${meta}<link rel="icon" href="${htmlEscape(icon ?? 'data:,')}">${style}</head><body><div id="hum-root"${session}>${html}</div>${runtime}${client}</body></html>`;
}

export function createServer({ command, args = [], css, title = 'Hum', lang = 'en', proxy, log,
  manifest,
  maxSessions = 32, maxPerUser = proxy ? 6 : maxSessions, idleTimeoutMs = 15 * 60_000,
  frameTimeoutMs = 30_000, shutdownTimeoutMs = 15_000, workerEnv = proxy ? {} : process.env }) {
  if (typeof command !== 'string' || !command || command.includes('\0') || !Array.isArray(args) ||
      !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) throw new TypeError('Expected executable and argv.');
  for (const n of [maxSessions, maxPerUser, idleTimeoutMs, frameTimeoutMs, shutdownTimeoutMs])
    if (!Number.isInteger(n) || n < 1 || n > 0x7fffffff) throw new RangeError('Invalid session limit or timeout.');
  const policy = proxy === undefined ? null : createPolicy(proxy);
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
  const cssBytes = policy && css && readFileSync(css);
  const sessions = new Map();
  const counts = new Map();
  let draining;

  function stopAll() {
    for (const {worker} of sessions.values()) worker.stop();
  }
  function killAll() {
    for (const {worker} of sessions.values()) worker.child.kill('SIGKILL');
  }
  function watchDisconnect(res, worker) {
    res.once('close', () => { if (!res.writableFinished) worker.stop(); });
  }

  async function open(user, res, page) {
    const count = counts.get(user) ?? 0;
    if (policy && count >= maxPerUser) throw error(429, 'Too many open pages. Close another tab and reload.');
    if (sessions.size >= maxSessions) throw error(503, 'Session limit reached. Try again later.');
    const token = randomBytes(24).toString('base64url');
    const worker = new Worker(page.args ? {...workerOptions, args: [...args, ...page.args]} : workerOptions);
    if (!sessions.size) process.once('exit', killAll);
    sessions.set(token, {user, worker, busy: false, retiring: false});
    counts.set(user, count + 1);
    // Charge both quotas until the process has really exited, including on
    // spawn failure, idle expiry and client disconnect during the first frame.
    worker.closed.then(() => {
      sessions.delete(token);
      const remaining = counts.get(user) - 1;
      if (remaining) counts.set(user, remaining); else counts.delete(user);
      if (!sessions.size) process.off('exit', killAll);
      log?.({event: 'session_closed', sessions: sessions.size});
    });
    watchDisconnect(res, worker);
    const html = await worker.firstFrame();
    send(res, 200, 'text/html', renderDocument(page, html, token));
  }

  async function route(req, res, path) {
    if (draining) throw error(503, 'Service is shutting down.');
    const user = policy ? policy.authenticate(req) : localRequest(req) ? 'local' : null;
    if (!user) throw error(403, 'Request not permitted.');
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
    if (path === '/app.css') return send(res, 200, 'text/css', cssBytes ?? await readFile(css));
    if (policy && path !== '/_hum/close') {
      const retry = policy.admit(user);
      if (retry) {
        res.setHeader('Retry-After', retry);
        throw error(429, 'Too many requests. Try again later.');
      }
    }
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

  const server = httpServer({requestTimeout: 30_000, headersTimeout: 15_000, connectionsCheckingInterval: 5000}, (req, res) => {
    const path = req.url.split('?', 1)[0];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'GET' && (path === '/healthz' || path === '/readyz') &&
        (req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1')) {
      const ready = path === '/healthz' || !draining;
      return send(res, ready ? 200 : 503, 'text/plain', ready ? 'ok' : 'draining');
    }
    if (log) {
      const start = performance.now();
      res.once('close', () => log({event: 'request', method: req.method, route: routes.has(path) ? path : 'other',
        status: res.writableFinished ? res.statusCode : 499, ms: Math.round(performance.now() - start), sessions: sessions.size}));
    }
    route(req, res, path).catch(e => {
      if (res.destroyed) return;
      if (!req.complete) res.shouldKeepAlive = false;
      const status = e.status ?? 500;
      const message = e.status ? e.message : 'Internal server error.';
      if (pages.has(path) && req.headers.accept?.includes('text/html')) {
        const body = `<main><h1>${status}</h1><p>${htmlEscape(message)}</p><a href="${htmlEscape(path)}">Try again</a></main>`;
        return send(res, status, 'text/html', renderDocument({title, lang}, body));
      }
      send(res, status, 'application/json', JSON.stringify({error: message}));
    });
  });
  server.maxHeadersCount = 0; // Inspect duplicates even at the end; Node's byte cap still applies.
  server.maxConnections = 128;
  server.once('close', stopAll);

  // Validate both directions of the real executable before publishing a port.
  // An empty line is invalid, so it must never cause an application update.
  server.probe = async () => {
    const worker = new Worker(workerOptions);
    try {
      const html = await worker.firstFrame();
      const frame = await worker.exchange('\n');
      if (frame.status !== 'stale' || frame.revision !== '0' || frame.html !== html)
        throw error(502, 'Worker failed the startup probe.');
    } finally {
      worker.stop();
      await worker.closed;
    }
  };
  server.drain = () => {
    if (draining) return draining;
    log?.({event: 'draining', sessions: sessions.size});
    draining = new Promise(resolve => {
      const deadline = setTimeout(() => {
        server.closeAllConnections();
        stopAll();
      }, shutdownTimeoutMs).unref();
      server.close(() => {
        clearTimeout(deadline);
        Promise.all(Array.from(sessions.values(), s => s.worker.closed)).then(resolve);
      });
    });
    return draining;
  };
  return server;
}

async function main(argv) {
  const sep = argv.indexOf('--');
  if (sep < 0 || !argv[sep + 1]) throw new Error('Usage: node host/server.mjs [--production] [--port N] [--title TEXT] [--css FILE] [--lang LANG] -- COMMAND [ARGS...]');
  const {values} = parseArgs({args: argv.slice(0, sep), options: {
    port: {type: 'string', default: '4317'}, css: {type: 'string'}, title: {type: 'string'}, lang: {type: 'string'},
    production: {type: 'boolean', default: false},
  }});
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error('Invalid port.');
  const {production, port, ...options} = values;
  if (production) {
    const manifest = new URL('../web/routes.json', import.meta.url);
    if (existsSync(manifest)) options.manifest = manifest;
    const env = process.env;
    const limit = name => env[name] === undefined ? undefined : Number(env[name]);
    const secret = await readFile('/run/secrets/hum_proxy', 'utf8');
    options.proxy = {origin: env.HUM_ORIGIN, secret: secret.replace(/\r?\n$/, ''), requestsPerMinute: limit('HUM_REQUESTS_PER_MINUTE')};
    options.maxSessions = limit('HUM_MAX_SESSIONS');
    options.maxPerUser = limit('HUM_MAX_PER_USER');
    options.frameTimeoutMs = limit('HUM_FRAME_TIMEOUT_MS');
    options.idleTimeoutMs = limit('HUM_IDLE_TIMEOUT_MS');
    options.log = entry => console.log(JSON.stringify({time: new Date().toISOString(), ...entry}));
  }
  const server = createServer({...options, command: argv[sep + 1], args: argv.slice(sep + 2)});
  if (production) await server.probe();
  server.on('error', err => { console.error(err.message); process.exitCode = 1; });
  process.once('SIGINT', server.drain);
  process.once('SIGTERM', server.drain);
  server.listen(Number(port), production ? '0.0.0.0' : '127.0.0.1', () => {
    if (production) options.log({event: 'ready', port: server.address().port});
    else console.log(`http://127.0.0.1:${server.address().port}`);
  });
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
}
