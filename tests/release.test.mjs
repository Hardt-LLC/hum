import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const composeFile = fileURLToPath(new URL('../deploy/compose.yaml', import.meta.url));

// Verify the actual TLS chain with this project's CA, without trusting it system-wide.
function challenge(origin, ca) {
  return new Promise((resolve, reject) => {
    get(origin, { ca, family: 4, agent: false, signal: AbortSignal.timeout(5000) }, res => {
      res.resume();
      resolve([res.statusCode, res.headers['www-authenticate']]);
    }).on('error', reject);
  });
}

async function release(t, image, useKeys = false) {
  const project = `hum-test-${randomUUID()}`;
  const dir = await mkdtemp(join(tmpdir(), 'hum-release-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(COMPOSE_|HUM_)/.test(name)));
  Object.assign(env, {
    HUM_IMAGE: image, HUM_SECRETS_DIR: dir,
    HUM_HOSTNAME: 'localhost', HUM_BIND_IP: '127.0.0.1', HUM_HTTPS_PORT: '0',
  });
  const files = ['-f', composeFile];
  if (useKeys) {
    files.push('-f', fileURLToPath(new URL('../deploy/keys.yaml', import.meta.url)));
    env.HUM_READERS = '2';
  }
  function compose(args, input) {
    const { status, stdout, stderr, error } = spawnSync('docker', [
      'compose', '--env-file', '/dev/null', '-p', project, ...files, ...args,
    ], { env, input, encoding: 'utf8', timeout: 120000 });
    if (error) throw error;
    // Never echo output from subcommands handling account credentials.
    if (status !== 0) {
      const reason = args[0] === 'up' ? stderr.trim().split('\n').at(-1) : '';
      throw new Error(`docker compose ${args[0]} failed (status ${status}) ${reason}`);
    }
    return stdout.trim();
  }
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { compose(['down', '--volumes']); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  });

  let key;
  if (useKeys) {
    const path = join(dir, 'keys');
    key = execFileSync('./hum', ['key', 'alice', path], {encoding: 'utf8'}).trim();
    await chmod(path, 0o444);
  }
  const proxyFile = join(dir, 'proxy');
  const usersFile = join(dir, 'users');
  await writeFile(proxyFile, randomBytes(32).toString('hex'), { mode: 0o400 });
  // Local Compose file secrets retain host permissions. The enclosing directory is 0700.
  await chmod(proxyFile, 0o444);
  await writeFile(usersFile, '', { mode: 0o600 });
  const alice = { username: 'alice', password: randomBytes(24).toString('hex') };
  const bob = { username: 'bob', password: randomBytes(24).toString('hex') };
  const users = [alice, bob].map(({ username, password }) => {
    const hash = compose(['run', '--rm', '--no-deps', '-T', 'proxy', 'caddy', 'hash-password',
      '--algorithm', 'bcrypt', '--bcrypt-cost', '10'], password);
    return `${username} ${hash}\n`;
  });
  await writeFile(usersFile, users.join(''));

  // Have Docker allocate and hold the loopback port; no probe/release/rebind race.
  compose(['up', '-d', '--no-deps', 'proxy']);
  const binding = compose(['port', 'proxy', '8443']);
  assert.match(binding, /^127\.0\.0\.1:[1-9]\d*$/);
  env.HUM_HTTPS_PORT = binding.split(':')[1];
  const origin = `https://localhost:${env.HUM_HTTPS_PORT}`;
  compose(['up', '-d', '--wait', '--wait-timeout', '90', '--no-deps', 'app']);
  const ca = compose(['exec', '-T', 'proxy', 'cat', '/data/caddy/pki/authorities/local/root.crt']);
  const [status, scheme] = await challenge(origin, ca);
  assert.equal(status, 401);
  assert.match(scheme, /^Basic\s/i);

  browser = await chromium.launch({ channel: process.env.HUM_BROWSER });
  async function login(credentials) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, httpCredentials: { ...credentials, origin } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const response = await page.goto(origin);
    assert.equal(response.status(), 200);
    return page;
  }
  const deploy = (...flags) => execFileSync('./hum', ['deploy', image, ...flags], {
    env: {...env, COMPOSE_PROJECT_NAME:project}, encoding:'utf8', stdio:'pipe', timeout:120000,
  });
  return {login, alice, bob, compose, origin, key, deploy};
}

test('preview protects a stopped local login and rejects liveness-only images', async t => {
  const image = process.env.HUM_SERVER_IMAGE || 'hum-server:local';
  const dir = await mkdtemp(join(tmpdir(), 'hum-preview-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COMPOSE_|HUM_)/.test(k)));
  Object.assign(env, {HUM_SECRETS_DIR:dir, COMPOSE_PROJECT_NAME:`hum-test-${randomUUID()}`, HUM_IMAGE:image});
  const options = {env, encoding:'utf8', stdio:'pipe'};
  const compose = (...args) => execFileSync('docker', ['compose','--env-file','/dev/null','-f',composeFile,...args], options).trim();
  const preview = (candidate, settings = {}) => spawnSync('./hum', ['deploy',candidate], {...options, env:{...env,...settings}});
  t.after(async () => {
    try { compose('down', '--volumes'); } finally { await rm(dir, {recursive:true,force:true}); }
  });
  for (const file of ['proxy','users']) await writeFile(join(dir,file), randomBytes(32).toString('hex'), {mode:0o400});
  const accounts = '/var/lib/hum/private-accounts.sqlite';
  env.HUM_ACCOUNTS = accounts;
  compose('create','--pull','never','app');
  const existing = compose('ps','--all','--quiet','app');
  assert.ok(existing);
  const ok = preview(image);
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, /private-accounts/);
  for (const settings of [{HUM_ACCOUNTS:undefined}, {HUM_ACCOUNTS:'/var/lib/hum/other.sqlite'}, {HUM_AUTH_MODE:'local-oidc'}]) {
    const denied = preview(image, settings);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /HUM_ACCOUNTS|HUM_AUTH_MODE/);
    assert.doesNotMatch(denied.stdout + denied.stderr, /private-accounts/);
  }
  for (const check of ['NONE', 'CMD curl -f http://127.0.0.1:4317/healthz']) {
    const candidate = execFileSync('docker', ['build','--platform','linux/amd64','--quiet','-'], {
      ...options, input:`FROM ${image}\nLABEL test=${env.COMPOSE_PROJECT_NAME}\nHEALTHCHECK ${check}\n`,
    }).trim();
    try {
      const denied = preview(candidate);
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, /readiness/);
    } finally { execFileSync('docker', ['image','rm',candidate], options); }
  }
  assert.equal(compose('ps','--all','--quiet','app'), existing);
  assert.equal(compose('ps','--quiet','app'), '');
});

test('released desk authenticates over TLS and binds edits and close to the document owner', async t => {
  const {login, alice, bob} = await release(t, process.env.HUM_IMAGE || 'hum-desk:local');
  const owner = await login(alice);
  assert.equal(await owner.title(), 'Hum');
  const other = await login(bob);
  const root = owner.locator('#hum-root[data-hum-session][data-hum-revision="0"]');
  const session = await root.getAttribute('data-hum-session');
  assert.ok(session);
  const statuses = await other.evaluate(async session => {
    const post = async (url, body) => (await fetch(url, {
      method: 'POST', headers: {
        ...(body && { 'Content-Type': 'application/json' }), 'X-Hum-Session': session,
        'X-Hum-User': 'alice', 'X-Hum-Proxy': 'not-the-proxy',
      }, body,
    })).status;
    return [
      await post('/_hum', JSON.stringify({ revision: '0', slot: 0, kind: 'submit', fields: [['title', 'text']] })),
      await post('/_hum/close'),
    ];
  }, session);
  assert.deepEqual(statuses, [410, 410]);

  // The denied close must leave the real owner's session usable.
  const input = owner.locator('.add input');
  const title = 'Ship the internal release';
  await input.fill(title);
  await input.press('Enter');
  await owner.locator('.tasks label').filter({ hasText: title }).waitFor();
  await owner.locator('#hum-root[data-hum-revision="1"]').waitFor();
  const probes = await other.evaluate(async () => Promise.all(['/healthz', '/readyz'].map(async path => (await fetch(path)).status)));
  assert.deepEqual(probes, [404, 404]);
});

test('a replacement server keeps committed tasks but not sessions behind the TLS proxy', async t => {
  const {login, alice, bob, compose, origin, key, deploy} = await release(t, process.env.HUM_SERVER_IMAGE || 'hum-server:local', true);
  const signIn = async page => {
    await page.getByLabel('Access key').fill(key);
    await page.getByRole('button', {name: 'Sign in'}).click();
  };
  const other = await login(bob);
  await signIn(other);
  await other.getByRole('alert').waitFor();
  const owner = await login(alice);
  await signIn(owner);
  await owner.getByText('Signed in as alice').waitFor();
  const title = 'Remember the release';
  const input = owner.getByRole('textbox', {name: 'New task'});
  await input.fill(title);
  await input.press('Enter');
  await owner.getByText(title, {exact: true}).waitFor();
  const active = () => compose(['ps', '-q', 'app']);
  const original = active();
  const plan = deploy('--keys');
  assert.ok(!plan.includes(key) && !plan.includes(alice.password));
  assert.throws(() => deploy('--apply'), /--keys/);
  assert.throws(() => deploy('--keys', '--identity', '--apply'), /Usage/);
  assert.equal(active(), original);
  deploy('--keys', '--apply');
  assert.notEqual(active(), original);
  await owner.goto(origin);
  await signIn(owner);
  await owner.getByText(title, {exact: true}).waitFor();
  await owner.getByRole('link', {name: 'View JSON'}).click();
  const tasks = JSON.parse(await owner.locator('body').innerText());
  assert.deepEqual(tasks.at(-1), {id: 3, title, done: false});
});
