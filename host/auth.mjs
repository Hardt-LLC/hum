import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { callbackEndpoint, createIdentity, maxTransactions } from './identity.mjs';
import { accountForm, openAccounts } from './accounts.mjs';
import { principal } from './policy.mjs';
import { error } from './worker.mjs';

export const endpoint = '/_hum/session';
export { callbackEndpoint };
const noRoles = Object.freeze([]);
// Cookie scope is a hostname, not an origin. Keep sessions off shared localhost and 127.0.0.1.
export const sessionHost = port => `hum-${port}.localhost:${port}`;
const token = () => randomBytes(32).toString('base64url');
const digest = key => createHash('sha256').update(key).digest('hex');
const configError = () => new Error('Invalid Hum access key file.');

function accounts(text) {
  const keys = new Map();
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
  if (existsSync(path)) accounts(readFileSync(path, 'utf8'));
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

function form(user, invalid, provider) {
  // Principal IDs are restricted to the proxy's ASCII alphabet. The submitted
  // key is never echoed, even on failure. This page works without a script.
  const content = user
    ? `<h1>Your session</h1><p>Signed in as ${user}</p><form class="add" method="post" action="${endpoint}"><a href="/">Back to app</a><button name="logout" value="1">Sign out</button></form>`
    : provider?.oauth ? `<h1>Sign in</h1><p>Use your identity provider to sign in to this server.</p><form method="post" action="${endpoint}"><button name="login" value="1">Sign in with identity provider</button></form>`
    : provider ? '<h1>Private API</h1><p>This server requires a bearer access token from its identity provider.</p>'
    : `<h1>Sign in</h1><p>Use the access key from this server’s administrator.</p><form method="post" action="${endpoint}"><label for="access">Access key</label><div class="add"><input id="access" type="password" name="key" autocomplete="current-password" required${invalid ? ' aria-invalid="true" aria-describedby="error"' : ''}><button>Sign in</button></div></form>${invalid ? '<p role="alert" id="error">Invalid access key. Check the key and try again.</p>' : ''}`;
  return `<main class="access"><header><small>Hum / Private server</small></header>${content}</main>`;
}

export function createAccess({keys, identity, accounts: accountPath, secure, origin, shared, sessionSeconds = 3600, maxSessions = 32, maxPerUser = maxSessions}) {
  if ([keys, identity, accountPath].filter(value => value !== undefined).length !== 1)
    throw new TypeError('Configure exactly one Hum credential source.');
  const local = accountPath !== undefined;
  if (local && shared) throw new TypeError('Local password accounts cannot share sessions across hosts.');
  let passwords;
  if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds < 1 || sessionSeconds > 86400) throw configError();
  const source = local ? null : readFileSync(keys ?? identity, 'utf8');
  // Never authorize a session minted under a different issuer, key file, role
  // mapping or transport policy. Pin the same bytes that were actually parsed.
  const scope = shared && digest(JSON.stringify([origin, secure, sessionSeconds, keys !== undefined, source]));
  const users = keys === undefined ? null : accounts(source);
  const provider = identity === undefined ? null : createIdentity(source, secure, origin, shared?.records(`oidc:${scope}`, maxTransactions));
  const sessions = shared?.records(`sessions:${scope}`, maxSessions, maxPerUser) ?? new Map();
  const name = secure ? '__Host-hum' : 'hum', bindingName = name + '-login';
  const live = entry => entry !== undefined && (shared || performance.now() < entry.until) &&
    (entry.expires === undefined || Date.now() < entry.expires);
  function lookup(key, proxyUser) {
    if (!users || !key || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
    const user = users.get(digest(key));
    if (user && (!secure || user === proxyUser)) return {user, roles: noRoles};
  }

  // Called only after Host, Origin and any release proxy principal are verified.
  async function access(req, res, path, type, body, proxyUser, show) {
    const dedicated = secure || req.headers.host.toLowerCase() === sessionHost(req.socket.localPort);
    const raw = dedicated ? cookie(req, name) : undefined;
    const id = raw === undefined ? undefined : digest(raw);
    const entry = id && await sessions.get(id);
    const current = live(entry) && (!secure || entry.user === proxyUser) ? entry : undefined;
    const auth = req.headersDistinct.authorization;
    const bearer = auth?.length === 1 && /^Bearer ([A-Za-z0-9._-]+)$/i.exec(auth[0]);
    const wantsPage = req.headers.accept?.includes('text/html');
    const redirect = location => { res.writeHead(303, {Location: location}).end(); };
    const login = () => redirect(dedicated ? endpoint : `http://${sessionHost(req.socket.localPort)}${endpoint}`);
    const deny = () => {
      if (!local) res.setHeader('WWW-Authenticate', 'Bearer realm="Hum"');
      throw error(401, 'Authentication required.');
    };
    const setCookie = (key, value, seconds, sameSite) => res.appendHeader('Set-Cookie',
      `${key}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${seconds}${secure ? '; Secure' : ''}`);
    const safe = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (!safe && (access.account(path) || id !== undefined) && !req.headers.origin) throw error(403, 'Origin required.');
    const credential = async key => {
      if (!provider) return lookup(key, proxyUser);
      try { return await provider.verify(key, proxyUser); } catch (cause) { if (cause.status === 401) return deny(); throw cause; }
    };
    async function issueSession(account, replaceId, register) {
      const duration = Math.floor(Math.min(sessionSeconds * 1000, account.expires === undefined ? Infinity : account.expires - Date.now()));
      if (duration <= 0) return deny();
      const fresh = token();
      if (shared) {
        await sessions.put(digest(fresh), account, duration, replaceId);
      } else {
        // Token-derived deadlines can precede older entries. Only sweep on mint.
        let count = 0;
        for (const [key, value] of sessions) {
          if (!live(value)) sessions.delete(key);
          else if (value.user === account.user && key !== replaceId) count++;
        }
        if (replaceId && !sessions.has(replaceId)) return deny();
        if (count >= maxPerUser) throw error(429, 'Too many sessions for this account.');
        if (!replaceId && sessions.size >= maxSessions) throw error(503, 'Session limit reached.');
        // No await between the capacity check, the insert and session issuance.
        if (register && !register()) return false;
        sessions.delete(replaceId);
        sessions.set(digest(fresh), {...account, until: performance.now() + duration});
      }
      setCookie(name, fresh, Math.ceil(duration / 1000), 'Strict');
      return true;
    }
    if (provider?.oauth && path === callbackEndpoint) {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); throw error(405, 'Method not allowed.'); }
      if (!dedicated || auth) return deny();
      const query = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
      const {account, sessionId} = await provider.finish(req.headers.host, query, cookie(req, bindingName), proxyUser);
      // Strict session cookies may be absent on the cross-site return. Rotate
      // only the session that started this flow, and never revive a logout.
      if (current && id !== sessionId) return deny();
      await issueSession(account, sessionId);
      setCookie(bindingName, '', 0, 'Lax');
      // A fresh same-origin navigation sends the Strict session cookie. Avoid a
      // redirect chain originating at the IdP, and never forward the code URL.
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer'}).end(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Signed in · Hum</title><main><h1>Signed in</h1><a href="/">Continue to the app</a></main></html>');
      return;
    }
    if (provider && auth && id !== undefined) return deny();
    if (path === endpoint) {
      if (req.method === 'GET' && wantsPage) {
        if (!dedicated) return login();
        if (local && !current) return show(accountForm(req.url === endpoint + '?signup'), 200);
        return show(form(current?.user, false, provider), 200);
      }
      if (req.method === 'POST' || req.method === 'DELETE') {
        if (!dedicated) throw error(403, 'Use the dedicated session hostname.');
        const native = req.method === 'POST' && type === 'application/x-www-form-urlencoded';
        if (native && auth || !native && body) throw error(400, 'Unexpected session input.');
        if (req.method === 'DELETE' || native && body === 'logout=1') {
          if (auth || !current) return deny();
          if (provider?.oauth) {
            await provider.cancel(cookie(req, bindingName));
            setCookie(bindingName, '', 0, 'Lax');
          }
          const revoked = shared ? await sessions.remove(id) : sessions.delete(id);
          if (!revoked) return deny();
          setCookie(name, '', 0, 'Strict');
          if (native) redirect(endpoint); else res.writeHead(204).end();
          return;
        }
        if (local) {
          if (!native || auth) return deny();
          const result = await passwords.authenticate(body, secure ? proxyUser : undefined);
          if (!result.user) {
            if (wantsPage) return show(accountForm(result.signup, result.message), result.status);
            throw error(result.status, result.message);
          }
          const issued = await issueSession({user: result.user, principal: result.principal, roles: noRoles}, current ? id : undefined, result.register);
          if (!issued) {
            const message = 'That username is taken. Choose another or sign in.';
            if (wantsPage) return show(accountForm(true, message), 409);
            throw error(409, message);
          }
          return redirect('/');
        }
        if (native && provider?.oauth && body === 'login=1') {
          const flow = await provider.start(req.headers.host, cookie(req, bindingName), proxyUser, current ? id : undefined);
          setCookie(bindingName, flow.binding, flow.seconds, 'Lax');
          // A link starts a new navigation. A form redirect would subject
          // every subsequent login and MFA origin to this page's form-action.
          const href = flow.location.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
          return show(`<main class="access"><h1>Sign in</h1><a rel="noreferrer" href="${href}">Continue to identity provider</a></main>`, 200);
        }
        const key = native && !provider ? /^key=([\w-]{43})$/.exec(body)?.[1] : bearer?.[1];
        const account = await credential(key);
        if (!account) {
          if (native && wantsPage) return show(form(undefined, true, provider), 401);
          return deny();
        }
        await issueSession(account, current ? id : undefined);
        if (native) redirect('/'); else res.writeHead(204).end();
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.setHeader('Allow', 'GET, HEAD, POST, DELETE');
        throw error(405, 'Method not allowed.');
      }
    }

    if (auth && id !== undefined) return deny();
    const account = auth ? await credential(bearer?.[1]) : current;
    if (!account) {
      if (wantsPage && req.method === 'GET' && !auth) return {redirect: login};
      return deny();
    }
    const {user, roles} = account;
    if (path === endpoint) {
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(provider ? {user, roles} : {user}));
      return;
    }
    // The opaque ID is immutable. Rotation always removes it before publishing
    // the replacement. Check it again after queuing and on each stream delivery.
    const active = !auth ? async () => live(await sessions.get(id))
      : account.expires === undefined ? undefined : () => Date.now() < account.expires;
    return {user: local ? account.principal : user, roles, session: !auth, active};
  }
  if (local) access.open = async () => { passwords = await openAccounts(accountPath); return passwords.close; };
  access.callback = !!provider?.oauth;
  access.account = path => path === endpoint || access.callback && path === callbackEndpoint;
  return access;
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
