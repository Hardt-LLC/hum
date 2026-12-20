import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createQuota } from './policy.mjs';
import { error } from './worker.mjs';

const derive = promisify(scrypt);
// The migration fixes the password format as well as its work factors. Change
// parameters only together with an explicit upgrade of existing credentials.
const schema = [{id: 'scrypt-65536-8-2', sql: 'CREATE TABLE accounts(username TEXT PRIMARY KEY, subject TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, digest TEXT NOT NULL) STRICT'}];
const unavailable = () => error(503, 'Account store unavailable.');
const invalid = 'Use a valid username and a password of 12 to 128 characters.';

export function accountForm(signup, message) {
  const title = signup ? 'Create account' : 'Sign in';
  const link = signup ? '<a href="/_hum/session">Sign in</a>' : '<a href="/_hum/session?signup">Create an account</a>';
  return `<main class="access"><header><small>Hum / Account</small></header><h1>${title}</h1>
    ${message ? `<p role="alert">${message}</p>` : ''}
    <form method="post" action="/_hum/session">
    <input type="hidden" name="action" value="${signup ? 'signup' : 'login'}">
    <label for="username">Username</label>
    <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" required aria-describedby="name-help">
    <small id="name-help">3–32 lowercase letters, numbers, hyphens or underscores. Start with a letter.</small>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="${signup ? 'new' : 'current'}-password" minlength="12" required aria-describedby="password-help">
    <small id="password-help">12–128 characters</small><button>${title}</button></form><p>${link}</p></main>`;
}

function credentials(body) {
  // URLSearchParams replaces malformed UTF-8. Do not silently turn two
  // different passwords into the same string, or accept duplicate fields.
  if (body.length > 2048) return;
  const values = Object.create(null);
  for (const field of body.split('&')) {
    const eq = field.indexOf('='), name = field.slice(0, eq);
    if (eq < 1 || !['action', 'username', 'password'].includes(name) || name in values) return;
    try { values[name] = decodeURIComponent(field.slice(eq + 1).replaceAll('+', ' ')); }
    catch { return; }
  }
  return values;
}

export async function openAccounts(path) {
  if (typeof path !== 'string' || !path || path === ':memory:' || path.includes('://'))
    throw error(503, 'HUM_ACCOUNTS requires a separate persistent SQLite file.');
  const {openSql} = await import('./sql.mjs');
  let db;
  try { db = openSql(path, schema); }
  catch { throw error(503, 'Cannot open the account store. Check its path, permissions and exclusive lock.'); }
  // Use the existing private, exclusively locked SQLite store. Transactions
  // here never span an await, the worker pipe or an application transaction.
  function statement(mode, sql, values) {
    db.begin(mode === 'query');
    const value = db.request(JSON.stringify([mode, sql, values]));
    if (!db.finish(true)) throw unavailable();
    return JSON.parse(value);
  }
  const admit = createQuota(8);
  let hashing = 0;
  return {
    close: db.close,
    async authenticate(body, principal) {
      const {action, username, password} = credentials(body) ?? {};
      const signup = action === 'signup';
      const reject = (status, message) => ({signup, status, message});
      if ((!signup && action !== 'login') || !username || !/^[a-z][a-z0-9_-]{2,31}$/.test(username) ||
          !password || password.includes('\0')) return reject(422, invalid);
      const length = Array.from(password).length;
      if (length < 12 || length > 128) return reject(422, invalid);
      const denied = () => reject(401, 'Check your username and password.');
      if (principal !== undefined && username !== principal) return denied();
      if (hashing >= 2 || admit(username)) return reject(429, 'Too many attempts. Try again in one minute.');
      const row = signup ? undefined : statement('query', 'SELECT subject,salt,digest FROM accounts WHERE username = ?', [username])[0];
      if (row && (!/^[a-f0-9]{32}$/.test(row.subject) || !/^[a-f0-9]{32}$/.test(row.salt) || !/^[a-f0-9]{64}$/.test(row.digest))) throw unavailable();
      // Unknown logins do the same expensive work as an incorrect password.
      const salt = row ? Buffer.from(row.salt, 'hex') : randomBytes(16);
      hashing++;
      let hash;
      try { hash = await derive(password, salt, 32, {N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024}); }
      finally { hashing--; }
      if (!signup && (!row || !timingSafeEqual(hash, Buffer.from(row.digest, 'hex')))) return denied();
      // A display name can be registered again in a replacement store. It must
      // never confer access to rows belonging to the original registration.
      const subject = signup ? randomBytes(16).toString('hex') : row.subject;
      const register = signup ? () => statement('execute',
        'INSERT INTO accounts(username,subject,salt,digest) VALUES (?,?,?,?) ON CONFLICT(username) DO NOTHING',
        [username, subject, salt.toString('hex'), hash.toString('hex')]) === 1 : undefined;
      return {user: username, principal: `local.${subject}.${username}`, register};
    },
  };
}
