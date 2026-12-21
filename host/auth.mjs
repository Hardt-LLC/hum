import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { callbackEndpoint, createIdentity, maxTransactions, sessionHost } from './identity.mjs';
import { accountForm, openAccounts } from './accounts.mjs';
import { principal } from './policy.mjs';
import { error } from './worker.mjs';

export const endpoint = '/_hum/session';
export { callbackEndpoint, sessionHost };
const noRoles = Object.freeze([]);
const token = () => randomBytes(32).toString('base64url');
const digest = key => createHash('sha256').update(key).digest('hex');
const configError = () => new Error('Invalid Hum access key file.');

function keyRoles(field) {
  if (field === undefined) return noRoles;
  const roles = field.split(',');
  if (roles.length > 16 || new Set(roles).size !== roles.length || roles.some(role => !/^[A-Za-z0-9_-]{1,48}$/.test(role))) throw configError();
  return Object.freeze(roles);
}

function accounts(text) {
  const keys = new Map();
  if (!text.endsWith('\n')) throw configError();
  for (const line of text.slice(0, -1).split('\n')) {
    const [user, hash, roles, ...extra] = line.split(' ');
    if (!principal.test(user) || !/^[0-9a-f]{64}$/.test(hash) || extra.length || keys.has(hash)) throw configError();
    keys.set(hash, {user, roles:keyRoles(roles)});
  }
  return keys;
}

// Keys are random credentials, never passwords. Only the digest is stored.
function issue(user, path, roles) {
  if (!principal.test(user)) throw configError();
  keyRoles(roles);
  if (existsSync(path)) accounts(readFileSync(path, 'utf8'));
  const key = token();
  appendFileSync(path, `${user} ${digest(key)}${roles ? ' ' + roles : ''}\n`, {mode: 0o600});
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

function providerForm(provider) {
  const buttons = provider.choices ? provider.choices.map(id => `<button name="provider" value="${id}">Sign in with ${id}</button>`).join(' ') : '<button name="login" value="1">Sign in with identity provider</button>';
  return `<form method="post" action="${endpoint}" aria-label="Sign in with an identity provider">${buttons}</form>`;
}

function form(user, invalid, provider, recovery = '') {
  // Principal IDs are restricted to the proxy's ASCII alphabet. The submitted
  // key is never echoed, even on failure. This page works without a script.
  const content = user
    ? `<h1>Your session</h1><p>Signed in as ${user}</p>${recovery}<form class="add" method="post" action="${endpoint}"><a href="/">Back to app</a><button name="logout" value="1">Sign out</button></form>`
    : provider?.oauth ? `<h1>Sign in</h1><p>Use your identity provider to sign in to this server.</p>${providerForm(provider)}`
    : provider ? '<h1>Private API</h1><p>This server requires a bearer access token from its identity provider.</p>'
    : `<h1>Sign in</h1><p>Use the access key from this server’s administrator.</p><form method="post" action="${endpoint}"><label for="access">Access key</label><div class="add"><input id="access" type="password" name="key" autocomplete="current-password" required${invalid ? ' aria-invalid="true" aria-describedby="error"' : ''}><button>Sign in</button></div></form>${invalid ? '<p role="alert" id="error">Invalid access key. Check the key and try again.</p>' : ''}`;
  return `<main class="access"><header><small>Hum / Private server</small></header>${content}</main>`;
}

export function createAccess({keys, identity, accounts: accountPath, authMode, mailDir, staticDir, uploadDir, secure, origin, shared, sessionSeconds = 3600, maxSessions = 32, maxPerUser = maxSessions}) {
  const local = accountPath !== undefined, combined = authMode === 'local-oidc';
  if (authMode !== undefined && (!combined || !local || identity === undefined || keys !== undefined))
    throw error(400, 'HUM_AUTH_MODE=local-oidc requires HUM_ACCOUNTS and HUM_IDENTITY, without HUM_KEYS. Otherwise omit HUM_AUTH_MODE.');
  if (!combined && [keys, identity, accountPath].filter(value => value !== undefined).length !== 1)
    throw new TypeError('Configure exactly one Hum credential source.');
  const mail = mailDir !== undefined;
  if (local && shared) throw new TypeError('Local password accounts cannot share sessions across hosts.');
  let passwords;
  if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds < 1 || sessionSeconds > 86400) throw configError();
  const source = keys !== undefined || identity !== undefined ? readFileSync(keys ?? identity, 'utf8') : null;
  // Never authorize a session minted under a different issuer, key file, role
  // mapping or transport policy. Pin the same bytes that were actually parsed.
  const scope = shared && digest(JSON.stringify([origin, secure, sessionSeconds, keys !== undefined, source]));
  const users = keys === undefined ? null : accounts(source);
  const provider = identity === undefined ? null : createIdentity(source, secure, origin, shared?.records(`oidc:${scope}`, maxTransactions), combined);
  if (combined && !provider.oauth) throw error(400, 'HUM_AUTH_MODE=local-oidc requires a browser OIDC provider.');
  const alternative = combined ? providerForm(provider) : '';
  const sessions = shared?.records(`sessions:${scope}`, maxSessions, maxPerUser) ?? new Map();
  const name = secure ? '__Host-hum' : 'hum', bindingName = name + '-login';
  const live = entry => entry !== undefined && (shared || performance.now() < entry.until) &&
    (entry.expires === undefined || Date.now() < entry.expires);
  function lookup(key, proxyUser) {
    if (!users || !key || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
    const account = users.get(digest(key));
    if (account && (!secure || account.user === proxyUser)) return account;
  }

  // Called only after Host, Origin and any release proxy principal are verified.
  async function access(req, res, path, type, body, proxyUser, show) {
    const dedicated = secure || req.headers.host.toLowerCase() === sessionHost(req.socket.localPort);
    const raw = dedicated ? cookie(req, name) : undefined;
    const binding = dedicated && provider?.oauth && access.account(path) ? cookie(req, bindingName) : undefined;
    const id = raw === undefined ? undefined : digest(raw);
    const entry = id && await sessions.get(id);
    const current = live(entry) && (!secure || entry.user === proxyUser) ? entry : undefined;
    const auth = req.headersDistinct.authorization;
    const bearer = auth?.length === 1 && /^Bearer ([A-Za-z0-9._-]+)$/i.exec(auth[0]);
    const wantsPage = req.headers.accept?.includes('text/html');
    const redirect = location => { res.writeHead(303, {Location: location}).end(); };
    const login = () => redirect(dedicated ? endpoint : `http://${sessionHost(req.socket.localPort)}${endpoint}`);
    const deny = () => {
      if (!local || provider) res.setHeader('WWW-Authenticate', 'Bearer realm="Hum"');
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
        const owner = account.principal ?? account.user;
        for (const [key, value] of sessions) {
          if (!live(value)) sessions.delete(key);
          else if ((value.principal ?? value.user) === owner && key !== replaceId) count++;
        }
        if (replaceId && !sessions.has(replaceId)) return deny();
        if (count >= maxPerUser) throw error(429, 'Too many sessions for this account.');
        if (!replaceId && sessions.size >= maxSessions) throw error(503, 'Session limit reached.');
        // Combined mode is single-host. No await between checking the
        // binding, committing the account and consuming the sign-in attempt.
        const claim = combined && binding && path === endpoint;
        if (claim && !provider.active(binding)) {
          setCookie(bindingName, '', 0, 'Lax');
          return deny();
        }
        if (register && !register()) return false;
        if (claim) {
          provider.cancel(binding);
          setCookie(bindingName, '', 0, 'Lax');
        }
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
      try {
        const {account, sessionId} = await provider.finish(req.headers.host, query, binding, proxyUser);
        // Strict session cookies may be absent on the cross-site return. Rotate
        // only the session that started this flow, and never revive a logout.
        if (current && id !== sessionId) return deny();
        await issueSession(account, sessionId);
      } finally {
        // A declined grant consumes the transaction too. A wrong state or
        // stale callback must not clear a still-pending replacement.
        if (combined && binding && !provider.active(binding)) setCookie(bindingName, '', 0, 'Lax');
      }
      if (!combined) setCookie(bindingName, '', 0, 'Lax');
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
        if (combined && auth) return deny();
        if (local) {
          const page = req.url.slice((endpoint + '?').length);
          if (!current) {
            if (combined && !provider.active(binding)) {
              const browser = token(), seconds = 15 * 60;
              provider.prepare(browser, seconds);
              setCookie(bindingName, browser, seconds, 'Lax');
            }
            const pages = mail ? ['signup','verify','recover','reset'] : ['signup'];
            return show(accountForm(pages.includes(page) ? page : 'login', undefined, mail, alternative), 200);
          }
          if (current.method === 'oidc') return show(form(current.user, false, null, '<p>Signed in with your identity provider.</p>'), 200);
          const method = combined ? '<p>Signed in with your local account.</p>' : '';
          if (mail) {
            if (!passwords.verified(current.user)) {
              if (page === 'enroll' || page === 'confirm') return show(accountForm(page, undefined, true), 200);
              return show(form(current.user, false, null, `${method}<p><a href="${endpoint}?enroll">Add a recovery email</a></p>`), 200);
            }
            return show(form(current.user, false, null, method + '<p>Recovery email verified.</p>'), 200);
          }
          return show(form(current.user, false, null, method), 200);
        }
        return show(form(current?.user, false, provider), 200);
      }
      if (req.method === 'POST' || req.method === 'DELETE') {
        if (!dedicated) throw error(403, 'Use the dedicated session hostname.');
        const native = req.method === 'POST' && type === 'application/x-www-form-urlencoded';
        if (native && auth || !native && body) throw error(400, 'Unexpected session input.');
        if (req.method === 'DELETE' || native && body === 'logout=1') {
          if (auth || !current) return deny();
          if (provider?.oauth) {
            await provider.cancel(binding);
            setCookie(bindingName, '', 0, 'Lax');
          }
          const revoked = shared ? await sessions.remove(id) : sessions.delete(id);
          if (!revoked) return deny();
          setCookie(name, '', 0, 'Strict');
          if (native) redirect(endpoint); else res.writeHead(204).end();
          return;
        }
        if (native && provider?.oauth) {
          const selection = provider.choices ? /^provider=([a-z][a-z0-9-]{0,31})$/.exec(body)?.[1] : body === 'login=1' ? '' : undefined;
          if (selection !== undefined) {
            if (combined && current) return deny();
            const flow = await provider.start(selection, req.headers.host, binding, proxyUser, current ? id : undefined);
            setCookie(bindingName, flow.binding, flow.seconds, 'Lax');
            // A link starts a new navigation. A form redirect would subject
            // every subsequent login and MFA origin to this page's form-action.
            const href = flow.location.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
            return show(`<main class="access"><h1>Sign in</h1><a rel="noreferrer" href="${href}">Continue to identity provider</a></main>`, 200);
          }
          if (!local) return deny();
        }
        if (local && native) {
          if (current?.method === 'oidc') return deny();
          const result = await passwords.authenticate(body, {proxyUser: secure ? proxyUser : undefined, current, manageOnly:combined && !!current,
            active: () => live(sessions.get(id)), site: secure ? origin : `http://${sessionHost(req.socket.localPort)}`,
            revoke: user => { for (const [key, value] of sessions) if (value.method === 'local' && value.user === user) sessions.delete(key); }});
          let reply = result;
          if (result.user) {
            if (await issueSession({user:result.user, principal:result.principal, method:'local', roles:noRoles}, current ? id : undefined, result.commit)) return redirect('/');
            reply = result.conflict;
          }
          if (wantsPage) show(reply.page === 'account' ? form(current.user, false, null, `<p>${reply.message}</p>`) :
            accountForm(reply.page, reply.message, mail, alternative), reply.status);
          else if (reply.status >= 400) throw error(reply.status, reply.message);
          else res.writeHead(reply.status, {'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify({message:reply.message}));
          if (reply.deliver) {
            // Send the same acknowledgement before even looking up membership. Drain tracks this task.
            await new Promise(resolve => setImmediate(resolve));
            try { reply.deliver(); } catch { console.error('Hum could not queue account mail. Check the private spool and account store.'); }
          }
          return;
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
      const info = combined ? {user:account.principal, username:user, method:account.method, roles} : provider ? {user, roles} : {user};
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(info));
      return;
    }
    // The opaque ID is immutable. Rotation always removes it before publishing
    // the replacement. Check it again after queuing and on each stream delivery.
    const active = !auth ? async () => live(await sessions.get(id))
      : account.expires === undefined ? undefined : () => Date.now() < account.expires;
    return {user: account.principal ?? user, roles, session: !auth, active};
  }
  if (local) access.open = async expectedFile => passwords = await openAccounts(accountPath, {mailDir, staticDir, uploadDir, expectedFile});
  access.callback = !!provider?.oauth;
  access.account = path => path === endpoint || access.callback && path === callbackEndpoint;
  return access;
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  if (process.argv.length !== 4 && !(process.argv.length === 6 && process.argv[4] === '--roles')) {
    console.error('Usage: ./hum key USER KEY_FILE [--roles ROLE[,ROLE...]]');
    process.exitCode = 2;
  } else {
    try { process.stdout.write(issue(process.argv[2], process.argv[3], process.argv[5]) + '\n'); }
    catch { console.error('Cannot issue an access key. Check the user ID, roles and key file.'); process.exitCode = 1; }
  }
}
