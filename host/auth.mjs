import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { principal } from './policy.mjs';
import { error } from './worker.mjs';

export const endpoint = '/_hum/session';
// Cookie scope is a hostname, not an origin. Keep sessions off shared localhost and 127.0.0.1.
export const sessionHost = port => `hum-${port}.localhost:${port}`;
const token = () => randomBytes(32).toString('base64url');
const digest = key => createHash('sha256').update(key).digest('hex');
const configError = () => new Error('Invalid Hum access key file.');

function accounts(path) {
  const keys = new Map();
  const text = readFileSync(path, 'utf8');
  if (!text.endsWith('\n')) throw configError();
  for (const line of text.slice(0, -1).split('\n')) {
    const [user, hash, ...extra] = line.split(' ');
    if (!principal.test(user) || !/^[0-9a-f]{64}$/.test(hash) || extra.length || keys.has(hash)) throw configError();
    keys.set(hash, user);
  }
  return keys;
}

// Keys are random credentials, never passwords. Only the digest is stored.
function issue(user, path) {
  if (!principal.test(user)) throw configError();
  if (existsSync(path)) accounts(path);
  const key = token();
  appendFileSync(path, `${user} ${digest(key)}\n`, {mode: 0o600});
  return key;
}

function cookie(req, name) {
  let found;
  for (const item of req.headers.cookie?.split(';') ?? []) {
    const field = item.trim();
    if (!field.startsWith(name + '=')) continue;
    if (found !== undefined) throw error(401, 'Ambiguous session.');
    found = field.slice(name.length + 1);
  }
  return found;
}

function form(user, invalid) {
  // Principal IDs are restricted to the proxy's ASCII alphabet. The submitted
  // key is never echoed, even on failure. This page works without a script.
  const content = user
    ? `<h1>Your session</h1><p>Signed in as ${user}</p><form class="add" method="post" action="${endpoint}"><a href="/">Back to app</a><button name="logout" value="1">Sign out</button></form>`
    : `<h1>Sign in</h1><p>Use the access key from this server’s administrator.</p><form method="post" action="${endpoint}"><label for="access">Access key</label><div class="add"><input id="access" type="password" name="key" autocomplete="current-password" required${invalid ? ' aria-invalid="true" aria-describedby="error"' : ''}><button>Sign in</button></div></form>${invalid ? '<p role="alert" id="error">Invalid access key. Check the key and try again.</p>' : ''}`;
  return `<main class="access"><header><small>Hum / Private server</small></header>${content}</main>`;
}

export function createAccess({keys, secure, sessionSeconds = 3600, maxSessions, maxPerUser}) {
  if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds < 1 || sessionSeconds > 86400) throw configError();
  const users = accounts(keys);
  const sessions = new Map();
  function lookup(key, proxyUser) {
    if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
    const user = users.get(digest(key));
    if (!secure || user === proxyUser) return user;
  }

  // Called only after the transport validated Host, any supplied Origin and
  // (in release mode) the proxy identity. There is no anonymous fallback.
  return (req, res, path, type, body, proxyUser, show) => {
    const name = secure ? '__Host-hum' : 'hum';
    const dedicated = secure || req.headers.host.toLowerCase() === sessionHost(req.socket.localPort);
    const id = dedicated ? cookie(req, name) : undefined;
    const now = performance.now();
    // Fixed lifetimes and insertion order keep expiry work amortized O(1).
    for (const [expired, entry] of sessions) {
      if (entry.until > now) break;
      sessions.delete(expired);
    }
    const current = sessions.get(id);
    const owner = !secure || current?.user === proxyUser ? current?.user : undefined;
    const auth = req.headersDistinct.authorization;
    const bearer = auth?.length === 1 && /^Bearer ([\w-]{43})$/i.exec(auth[0]);
    const wantsPage = req.headers.accept?.includes('text/html');
    const redirect = location => { res.writeHead(303, {Location: location}).end(); };
    const login = () => redirect(dedicated ? endpoint : `http://${sessionHost(req.socket.localPort)}${endpoint}`);
    const deny = () => {
      res.setHeader('WWW-Authenticate', 'Bearer realm="Hum"');
      throw error(401, 'Authentication required.');
    };
    const setCookie = (value, seconds) => res.setHeader('Set-Cookie',
      `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`);
    const safe = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (!safe && (path === endpoint || id !== undefined) && !req.headers.origin) throw error(403, 'Origin required.');

    if (path === endpoint) {
      if (req.method === 'GET' && wantsPage) return dedicated ? show(form(owner, false), 200) : login();
      if (req.method === 'POST' || req.method === 'DELETE') {
        if (!dedicated) throw error(403, 'Use the dedicated session hostname.');
        const native = req.method === 'POST' && type === 'application/x-www-form-urlencoded';
        if (native && auth || !native && body) throw error(400, 'Unexpected session input.');
        if (req.method === 'DELETE' || native && body === 'logout=1') {
          if (auth || !owner) return deny();
          sessions.delete(id);
          setCookie('', 0);
          if (native) redirect(endpoint); else res.writeHead(204).end();
          return;
        }
        const key = native ? /^key=([\w-]{43})$/.exec(body)?.[1] : bearer?.[1];
        const user = lookup(key, proxyUser);
        if (!user) {
          if (native && wantsPage) return show(form(undefined, true), 401);
          return deny();
        }
        let count = 0;
        for (const entry of sessions.values()) if (entry.user === user) count++;
        if (count - Number(owner === user) >= maxPerUser) throw error(429, 'Too many sessions for this account.');
        if (!owner && sessions.size >= maxSessions) throw error(503, 'Session limit reached.');
        if (owner) sessions.delete(id);
        const fresh = token();
        sessions.set(fresh, {user, until: now + sessionSeconds * 1000});
        setCookie(fresh, sessionSeconds);
        if (native) redirect('/'); else res.writeHead(204).end();
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.setHeader('Allow', 'GET, HEAD, POST, DELETE');
        throw error(405, 'Method not allowed.');
      }
    }

    if (auth && id !== undefined) return deny();
    const user = auth ? lookup(bearer?.[1], proxyUser) : owner;
    if (!user) {
      if (wantsPage && req.method === 'GET' && !auth) return {redirect: login};
      return deny();
    }
    if (path === endpoint) {
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify({user}));
      return;
    }
    // Long-lived subscriptions must not outlast logout, rotation or expiry.
    const active = auth ? undefined : () => sessions.get(id) === current && performance.now() < current.until;
    return {user, session: !auth, active};
  };
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  if (process.argv.length !== 4) {
    console.error('Usage: ./hum key USER KEY_FILE');
    process.exitCode = 2;
  } else {
    try { process.stdout.write(issue(process.argv[2], process.argv[3]) + '\n'); }
    catch { console.error('Cannot issue an access key. Check the user ID and key file.'); process.exitCode = 1; }
  }
}
