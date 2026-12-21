import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, lstatSync, opendirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createQuota } from './policy.mjs';
import { error } from './worker.mjs';

const derive = promisify(scrypt);
// The original ledger entry and scrypt format are also the migration path for password-only accounts.
const schema = [
  {id: 'scrypt-65536-8-2', sql: 'CREATE TABLE accounts(username TEXT PRIMARY KEY, subject TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, digest TEXT NOT NULL) STRICT'},
  {id: 'verified-email', sql: 'ALTER TABLE accounts ADD COLUMN email TEXT'},
  {id: 'unique-email', sql: 'CREATE UNIQUE INDEX accounts_email ON accounts(email)'},
  {id: 'mail-codes', sql: 'CREATE TABLE mail_codes(hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, username TEXT NOT NULL, email TEXT NOT NULL, expires INTEGER NOT NULL, UNIQUE(purpose,username,email)) STRICT'},
  {id: 'mail-expiry', sql: 'CREATE INDEX mail_expiry ON mail_codes(expires)'},
];
const unavailable = () => error(503, 'Account store unavailable.');
const invalid = 'Use a valid username and a password of 12 to 128 characters.';
const badCode = 'That code is invalid or expired. Request a new one.';
const busy = 'Too many attempts. Try again in one minute.';
const ttl = 15 * 60_000;
const accepted = (page, message, deliver) => ({page, message, status:202, deliver});
const rejected = (page, status, message) => ({page, status, message});
const signupMessage = 'If that username and email are available, check your inbox. Paste the code below and choose your password.';
const recoveryMessage = 'If the account has a verified email, a code will arrive there. Paste it below to choose a new password.';
const enrollMessage = 'If this address can be added, check your inbox. Paste the code below and enter your current password.';
const titles = {login:'Sign in', signup:'Create account', verify:'Verify email and create account', recover:'Forgot password',
  reset:'Reset password', enroll:'Add a recovery email', confirm:'Verify recovery email'};
const inputs = {login:['username','password'], signup:['username','password'], verify:['username','code','password'],
  recover:['username'], reset:['username','code','password'], enroll:['email'], confirm:['code','password']};
const signupInputs = ['username','email'];
const formFields = (page, mail) => page === 'signup' && mail ? signupInputs : inputs[page];
const link = (page, title = titles[page]) => `<a href="/_hum/session${page === 'login' ? '' : '?' + page}">${title}</a>`;

export function accountForm(page, message, mail, providerForm = '') {
  const title = titles[page], newPassword = ['signup','verify','reset'].includes(page);
  const fields = formFields(page, mail).map(field => {
    switch (field) {
      case 'username': return '<label for="username">Username</label><input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" required aria-describedby="name-help"><small id="name-help">3–32 lowercase letters, numbers, hyphens or underscores. Start with a letter.</small>';
      case 'email': return '<label for="email">Email address</label><input id="email" type="email" name="email" autocomplete="email" maxlength="254" required>';
      case 'code': return '<label for="code">Code from your email</label><input id="code" name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" required aria-describedby="code-help"><small id="code-help">Copy and paste the entire code. It expires in 15 minutes.</small>';
      case 'password': return `<label for="password">${newPassword ? 'New password' : 'Password'}</label><input id="password" name="password" type="password" autocomplete="${newPassword ? 'new' : 'current'}-password" minlength="12" required aria-describedby="password-help"><small id="password-help">12–128 characters</small>`;
    }
  });
  const links = page === 'login' ? [link('signup', 'Create an account'), ...(mail ? [link('recover')] : [])] : [link('login', 'Back to account')];
  if (mail && ['signup','recover','enroll'].includes(page)) links.push(link({signup:'verify', recover:'reset', enroll:'confirm'}[page], 'I already have a code'));
  if (['verify','reset','confirm'].includes(page)) links.push(link({verify:'signup', reset:'recover', confirm:'enroll'}[page], 'Request another code'));
  const button = mail && ['signup','enroll','recover'].includes(page) ? 'Send email code' : title;
  const combined = page === 'login' && providerForm;
  return `<main class="access"><header><small>Hum / Account</small></header><h1>${title}</h1>${message ? `<p role="status">${message}</p>` : ''}${combined ? '<h2 id="local-sign-in">Local account</h2>' : ''}<form method="post" action="/_hum/session"${combined ? ' aria-labelledby="local-sign-in"' : ''}><input type="hidden" name="action" value="${page}">${fields.join('')}<button>${button}</button></form><p>${links.join(' · ')}</p>${combined ? `<section aria-labelledby="provider-sign-in"><h2 id="provider-sign-in">Identity provider</h2><p>Use your provider account instead. It stays separate from your local account.</p>${providerForm}</section>` : ''}</main>`;
}

function credentials(body, mail) {
  if (body.length > 2048) return;
  const values = Object.create(null);
  for (const field of body.split('&')) {
    const eq = field.indexOf('='), name = field.slice(0, eq);
    if (eq < 1 || !['action','username','password','code','email'].includes(name) || name in values) return;
    try { values[name] = decodeURIComponent(field.slice(eq + 1).replaceAll('+', ' ')); }
    catch { return; }
  }
  const page = values.action;
  if (!Object.hasOwn(inputs, page) || !mail && page !== 'signup' && page !== 'login') return;
  const expected = formFields(page, mail);
  if (Object.keys(values).length === expected.length + 1 && expected.every(key => values[key])) return values;
}

// An unquoted ASCII dot-atom and DNS domain, never a display name, list or header.
function mailbox(value) {
  if (value.length > 254 || /[^\x21-\x7e]/.test(value)) return;
  const [local, domain, ...extra] = value.split('@');
  if (!local || local.length > 64 || !domain || extra.length || !domain.includes('.') ||
      !local.split('.').every(part => /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+$/.test(part)) ||
      !domain.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))) return;
  return local + '@' + domain.toLowerCase();
}

// A bind mount need not share a path prefix with the same directory elsewhere.
// An account file and its parent directories may not exist on a first start.
const big = {bigint:true};
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
function contains(parent, path) {
  while (!lstatSync(path, {throwIfNoEntry:false})) path = dirname(path);
  let dir = realpathSync.native(path);
  for (;;) {
    if (same(parent, lstatSync(dir, big))) return true;
    const next = dirname(dir);
    if (dir === next) return false;
    dir = next;
  }
}
function openSpool(path, accounts, directories) {
  const unsafe = () => error(503, 'HUM_MAIL_DIR must be a separate private writable directory owned by the host user (mode 0700).');
  const privateDir = st => st.isDirectory() && st.uid === BigInt(process.getuid()) && (st.mode & 0o777n) === 0o700n;
  let dir, stat;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw unsafe();
    const selected = resolve(path);
    stat = lstatSync(selected, big);
    if (!privateDir(stat)) throw unsafe();
    dir = realpathSync.native(selected);
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    if (contains(stat, dirname(accounts))) throw unsafe();
    for (const directory of directories) {
      if (directory === undefined) continue;
      const other = realpathSync.native(resolve(directory));
      if (contains(stat, other) || contains(lstatSync(other, big), dir)) throw unsafe();
    }
  } catch { throw unsafe(); }
  return function spool(to, username, page, code, site) {
    // Operators control the parent directory and relay. Never follow a replacement root.
    const current = lstatSync(dir, big);
    if (!privateDir(current) || !same(current, stat)) throw unsafe();
    const stream = opendirSync(dir);
    try {
      let count = 0;
      while (stream.readSync()) if (++count >= 1024) throw error(503, 'Mail queue is full.');
    } finally { stream.closeSync(); }
    const id = randomBytes(16).toString('hex'), tmp = join(dir, `.${id}.tmp`);
    const domain = new URL(site).hostname, sender = mailbox('no-reply@' + domain) ?? 'no-reply@localhost.invalid';
    const text = [`From: Hum <${sender}>`, `To: ${to}`, `Date: ${new Date().toUTCString().replace('GMT','+0000')}`,
      `Message-ID: <${id}@${sender.split('@')[1]}>`, `Subject: Hum - ${titles[page]}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=us-ascii', '',
      `Account: ${username}`, `Site: ${site}`, '', `To ${titles[page].toLowerCase()}, open your Hum account page yourself.`,
      `Choose "I already have a code" on the request form.`, `Code: ${code}`, '',
      'This code expires in 15 minutes. Do not share it.', 'If you did not request this, ignore this message.', ''].join('\r\n');
    try {
      writeFileSync(tmp, text, {flag:'wx', mode:0o600, flush:true});
      renameSync(tmp, join(dir, id + '.eml'));
    } finally { rmSync(tmp, {force:true}); }
  };
}

export function accountFile(path) {
  if (typeof path !== 'string' || !path || path === ':memory:' || path.includes('://'))
    throw error(503, 'HUM_ACCOUNTS requires a separate persistent SQLite file.');
  return resolve(path);
}

export async function openAccounts(path, {mailDir, staticDir, uploadDir, expectedFile} = {}) {
  path = accountFile(path);
  const {openSql} = await import('./sql.mjs');
  // Validate private storage boundaries before committing an irreversible schema upgrade.
  const directories = [staticDir, uploadDir];
  const spool = mailDir === undefined ? undefined : openSpool(mailDir, path, directories);
  for (const directory of directories) {
    if (directory !== undefined && contains(lstatSync(realpathSync.native(directory), big), dirname(path)))
      throw error(503, 'Keep the account database outside static and upload directories.');
  }
  let db;
  try { db = openSql(path, schema, expectedFile); }
  catch { throw error(503, 'Cannot open the account store. Check its path, permissions and exclusive lock.'); }
  function transaction(read, work) {
    db.begin(read);
    let value;
    try { value = work(); }
    catch (cause) { db.finish(false); throw cause; }
    if (!db.finish(true)) throw unavailable();
    return value;
  }
  function statement(mode, sql, values) {
    const value = db.request(JSON.stringify([mode, sql, values]));
    if (value === 'null') throw unavailable();
    return JSON.parse(value);
  }
  const query = (sql, ...values) => statement('query', sql, values)[0];
  const execute = (sql, ...values) => statement('execute', sql, values);
  const account = username => query('SELECT subject,salt,digest FROM accounts WHERE username = ?', username);
  const address = username => query('SELECT email FROM accounts WHERE username = ?', username);
  const admit = createQuota(8), mailUsers = createQuota(4), recipients = createQuota(4), mailTotal = createQuota(60);
  let hashing = 0;
  function sendCode(page, username, email, site) {
    if (mailUsers(username) || mailTotal('all')) return;
    transaction(false, () => {
      const row = address(username);
      if (page === 'reset') email = row?.email;
      else if (page === 'verify' ? row : !row || row.email) return;
      if (!email || page !== 'reset' && query('SELECT username FROM accounts WHERE email = ?', email)) return;
      const now = Date.now();
      const prior = query('SELECT expires FROM mail_codes WHERE purpose = ? AND username = ? AND email = ?', page, username, email);
      if (prior?.expires > now + ttl - 60_000 || recipients(email)) return;
      const code = randomBytes(32).toString('base64url'), hash = createHash('sha256').update(code).digest('hex');
      execute('DELETE FROM mail_codes WHERE expires <= ?', now);
      execute('INSERT INTO mail_codes(hash,purpose,username,email,expires) VALUES (?,?,?,?,?) ON CONFLICT(purpose,username,email) DO UPDATE SET hash=excluded.hash, expires=excluded.expires', hash, page, username, email, now + ttl);
      // No HTTP response or log contains the code. A spool failure rolls back the request.
      spool(email, username, page, code, site);
    });
  }
  return {
    file: db.file,
    close: db.close,
    verified: username => !!transaction(true, () => address(username))?.email,
    async authenticate(body, {proxyUser, current, active, revoke, site, manageOnly}) {
      const values = credentials(body, spool);
      if (!values) return rejected('login', 422, 'Check the form fields and try again.');
      const {action, password, code} = values, enrolling = action === 'enroll' || action === 'confirm';
      const username = enrolling ? current?.user : values.username;
      const reject = (status, message) => rejected(action, status, message);
      const denied = () => reject(401, 'Check your username and password.');
      if (manageOnly && !enrolling) throw error(401, 'Sign out before signing in again.');
      if (enrolling && !current) return denied();
      if (!/^[a-z][a-z0-9_-]{2,31}$/.test(username)) return reject(422, invalid);
      if (proxyUser !== undefined && proxyUser !== username) return denied();
      if (spool && ['signup','recover','enroll'].includes(action)) {
        const email = values.email && mailbox(values.email);
        if (values.email && !email) return reject(422, 'Use a valid email address.');
        const page = {signup:'verify', recover:'reset', enroll:'confirm'}[action];
        return accepted(page, {signup:signupMessage, recover:recoveryMessage, enroll:enrollMessage}[action], () => {
          if (!enrolling || active()) sendCode(page, username, email, site);
        });
      }
      let length = 0;
      for (const _ of password) length++;
      if (password.includes('\0') || length < 12 || length > 128) return reject(422, invalid);
      if (hashing >= 2 || admit(username)) return reject(429, busy);
      let hashKey;
      if (code !== undefined) {
        if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return reject(401, badCode);
        hashKey = createHash('sha256').update(code).digest('hex');
      }
      const challenge = () => query('SELECT email FROM mail_codes WHERE hash = ? AND purpose = ? AND username = ? AND expires > ?', hashKey, action, username, Date.now());
      if (hashKey && !transaction(true, challenge)) return reject(401, badCode);
      const checking = action === 'login' || enrolling;
      const row = checking ? transaction(true, () => account(username)) : undefined;
      if (row && (!/^[a-f0-9]{32}$/.test(row.subject) || !/^[a-f0-9]{32}$/.test(row.salt) || !/^[a-f0-9]{64}$/.test(row.digest))) throw unavailable();
      const salt = row ? Buffer.from(row.salt, 'hex') : randomBytes(16);
      hashing++;
      let hash;
      try { hash = await derive(password, salt, 32, {N:65536, r:8, p:2, maxmem:96 * 1024 * 1024}); }
      finally { hashing--; }
      if (checking && (!row || !timingSafeEqual(hash, Buffer.from(row.digest, 'hex')))) return denied();
      const consume = () => execute('DELETE FROM mail_codes WHERE username = ?', username);
      if (action === 'reset' || enrolling) {
        const changed = transaction(false, () => {
          const proof = challenge();
          if (!proof) return false;
          const updated = enrolling ? active() && execute('UPDATE OR IGNORE accounts SET email = ? WHERE username = ? AND email IS NULL AND digest = ?', proof.email, username, row.digest) :
            execute('UPDATE accounts SET salt = ?, digest = ? WHERE username = ? AND email = ?', salt.toString('hex'), hash.toString('hex'), username, proof.email);
          if (!updated) return false;
          consume(); return true;
        });
        if (!changed) return reject(401, badCode);
        if (!enrolling) revoke(username);
        return {status:200, page:enrolling ? 'account' : 'login', message:enrolling ? 'Recovery email verified.' : 'Password changed. Sign in with your new password.'};
      }
      const subject = row?.subject ?? randomBytes(16).toString('hex');
      const principal = `local.${subject}.${username}`;
      // The access layer calls commit synchronously at session issuance, AFTER checking capacity.
      // A password reset may finish during scrypt. Never mint a session for a stale credential.
      const commit = action === 'login' ? () => transaction(true, () => account(username)?.digest === row.digest) :
        () => transaction(false, () => {
          const proof = hashKey && challenge();
          if (hashKey && !proof) return false;
          const ok = execute('INSERT INTO accounts(username,subject,salt,digest,email) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
            username, subject, salt.toString('hex'), hash.toString('hex'), proof?.email ?? null);
          if (ok && proof) consume();
          return !!ok;
        });
      const conflict = action === 'login' ? denied() : action === 'verify' ? reject(401, badCode) : reject(409, 'That username is taken. Choose another or sign in.');
      return {user:username, principal, commit, conflict};
    },
  };
}
