import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

// A Compose interface change can cancel a loopback navigation. Chromium may
// commit its error document *after* goto rejects, interrupting an immediate retry.
async function openReleasePage(page, url) {
  let response;
  try {
    response = await page.goto(url);
  } catch (error) {
    if (!/^page\.goto: net::ERR_NETWORK_CHANGED\b/.test(error.message)) throw error;
    console.info('Release GET failed: ERR_NETWORK_CHANGED; waiting for Chromium error document');
    await page.waitForURL('chrome-error://chromewebdata/', {waitUntil:'commit'});
    console.info('Chromium error document committed; reissuing the same GET once');
    response = await page.goto(url);
  }
  assert.equal(response.status(), 200);
  return response;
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
  async function login(credentials, path = '/') {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, httpCredentials: { ...credentials, origin } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await openReleasePage(page, origin + path);
    return page;
  }
  function deploy(args, settings = {}) {
    return execFileSync('./hum', ['deploy', ...args], {
      env: {...env, COMPOSE_PROJECT_NAME:project, ...settings}, encoding:'utf8', stdio:'pipe', timeout:120000,
    });
  }
  return {login, alice, bob, compose, origin, key, deploy, dir};
}

test('standalone native release requires keys by default and serves without a host runtime', {skip:!process.env.HUM_TEST_NATIVE_IMAGE}, async t => {
  const image = process.env.HUM_TEST_NATIVE_IMAGE;
  const docker = (...args) => execFileSync('docker', args, {encoding:'utf8', stdio:'pipe'}).trim();
  const run = ['run', '--platform', 'linux/amd64', '--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
  const refused = spawnSync('docker', [...run, '--rm', '--network', 'none', image], {encoding:'utf8', timeout:8000});
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Invalid native key file/);
  const dir = await mkdtemp(join(tmpdir(), 'hum-native-image-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir, 'keys'), token = randomBytes(32).toString('hex');
  await writeFile(path, `operator - ${token}\n`, {mode:0o600});
  const user = docker('info', '--format', '{{json .SecurityOptions}}').includes('name=rootless') ? '0:0' : `${process.getuid()}:${process.getgid()}`;
  const id = docker(...run, '-d', '--user', user, '-p', '127.0.0.1::4318', '-v', `${path}:/run/secrets/hum_native_keys:ro`, image);
  t.after(() => docker('rm', '-fv', id));
  const origin = 'http://' + docker('port', id, '4318/tcp');
  // curl retries connection refusal only, never a POST or a failed authentication.
  assert.equal(execFileSync('curl', ['-sS', '--retry', '5', '--retry-connrefused', '--retry-delay', '1', '-o', '/dev/null', '-w', '%{http_code}', origin + '/api/count'], {encoding:'utf8'}), '401');
  const headers = {Authorization:`Bearer ${token}`};
  const reply = await fetch(origin + '/api/count', {method:'POST', headers});
  assert.equal(reply.status, 200);
  assert.equal(await reply.json(), 1);
  assert.equal(await (await fetch(origin + '/api/count', {headers})).json(), 1);
  const files = execFileSync('tar', ['-tf', '-'], {input:execFileSync('docker', ['export', id], {maxBuffer:64*1024*1024}), encoding:'utf8'}).split('\n');
  for (const file of ['app', 'LICENSE', 'rattle-licenses.tar.gz']) assert.ok(files.includes(file));
  assert.ok(!files.some(path => /^(?:opt|usr|bin|host|web|workspace)\//.test(path)));
});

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
  env.HUM_DATABASE = '/var/lib/hum/private-tasks.sqlite';
  env.HUM_MAIL_DIR = '/var/lib/hum/private-outbox';
  compose('create','--pull','never','app');
  const existing = compose('ps','--all','--quiet','app');
  assert.ok(existing);
  const ok = preview(image);
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, /private-(accounts|tasks|outbox)/);
  const manifest = join(dir, 'migrations.json');
  assert.match(preview(image, {HUM_MIGRATIONS_COMPAT:join(dir, 'other')}).stderr, /HUM_MIGRATIONS_COMPAT/);
  assert.match(preview(image, {HUM_MIGRATIONS_COMPAT:manifest}).stderr, /migrations.json/);
  await writeFile(manifest, JSON.stringify([{id:'expand', sql:'CREATE TABLE next_release(id INTEGER)'}]), {mode:0o444});
  const rollout = preview(image, {HUM_MIGRATIONS_COMPAT:manifest, HUM_INSTANCE_ID:'west-1'});
  assert.equal(rollout.status, 0, rollout.stderr);
  assert.doesNotMatch(rollout.stdout + rollout.stderr, /next_release/);
  for (const settings of [{HUM_ACCOUNTS:undefined}, {HUM_ACCOUNTS:'/var/lib/hum/other.sqlite'}, {HUM_AUTH_MODE:'local-oidc'},
    {HUM_DATABASE:undefined}, {HUM_DATABASE:'postgres://user:private-password@localhost/other'},
    {HUM_MAIL_DIR:undefined}, {HUM_MAIL_DIR:'/var/lib/hum/other-mail'}]) {
    const denied = preview(image, settings);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /HUM_ACCOUNTS|HUM_AUTH_MODE|HUM_DATABASE|HUM_MAIL_DIR/);
    assert.doesNotMatch(denied.stdout + denied.stderr, /private-(accounts|tasks|outbox|password)/);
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

test('guarded rollback requires the predecessor’s exact approval after a real schema expansion', async t => {
  const work = await mkdtemp(join(tmpdir(), 'hum-expansion-'));
  const cli = fileURLToPath(new URL('../hum', import.meta.url));
  const project = join(work, 'tracker'), schema = join(work, 'models.json');
  const tag = `hum-test-${randomUUID()}`;
  const run = (cwd, command, ...args) => execFileSync(command, args, {cwd, encoding:'utf8', stdio:'pipe'}).trim();
  async function build(version, model, ...flags) {
    await writeFile(schema, JSON.stringify({models:[model]}));
    run(work, cli, 'generate', '--hosted', 'models', 'tracker', schema, ...flags);
    run(project, './hum', 'release', 'app', `${tag}:${version}`);
    return run(work, 'docker', 'image', 'inspect', '-f', '{{.Id}}', `${tag}:${version}`);
  }
  const notes = {name:'notes', fields:['title:text']};
  let old, next, stack;
  try {
    old = await build('old', notes);
    next = await build('next', {...notes, fields:[...notes.fields,'priority:integer'], defaults:{priority:0}}, '--update','--apply');
    stack = await release(t, old);
  } finally {
    t.after(async () => {
      spawnSync('docker', ['image','rm',`${tag}:old`,`${tag}:next`]);
      await rm(work, {recursive:true, force:true});
    });
  }
  const {deploy, compose, dir, login, alice, origin} = stack;
  const manifest = join(dir, 'migrations.json'), approved = {HUM_MIGRATIONS_COMPAT:manifest};
  const text = run(project, './hum', 'migrate', '--manifest');
  async function install(content) {
    await writeFile(manifest + '.tmp', content, {mode:0o444});
    await rename(manifest + '.tmp', manifest);
  }
  await install(text);
  deploy([old,'--apply'], approved);
  deploy([next,'--apply']);
  deploy([next,'--apply']); // Keep the last distinct image and its approval together.
  const active = () => compose(['ps','-q','app']);
  const current = active(), rollback = [old,'--rollback-from',next,'--apply'];
  assert.throws(() => deploy(rollback), /migration approval/i);
  await install(text + '\n');
  assert.throws(() => deploy(rollback, approved), /migration approval/i);
  await install(text);
  assert.throws(() => deploy(rollback, {...approved, HUM_INSTANCE_ID:'different'}), /configuration/i);
  assert.equal(active(), current);
  const owner = await login(alice, '/notes');
  const saved = await owner.evaluate(async () => {
    const reply = await fetch('/notes', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({title:'Retained', priority:8})});
    return [reply.status, await reply.json()];
  });
  assert.deepEqual(saved, [201, {id:1, revision:1, title:'Retained', priority:8}]);
  deploy(rollback, approved);
  assert.deepEqual(await (await openReleasePage(owner, origin + '/notes')).json(), {items:[{id:1, revision:1, title:'Retained'}], next_after:null});
  const forward = [next,'--rollback-from',old,'--apply'];
  assert.throws(() => deploy(forward, approved), /migration approval/i);
  deploy(forward);
  assert.deepEqual(await (await openReleasePage(owner, origin + '/notes')).json(), {items:[saved[1]], next_after:null});
});

test('guarded rollback restores the exact previous server, proxy login and committed tasks', async t => {
  const image = process.env.HUM_SERVER_IMAGE || 'hum-server:local';
  const {login, alice, bob, compose, origin, key, deploy, dir} = await release(t, image, true);
  const docker = (...args) => execFileSync('docker', args, {encoding:'utf8', stdio:'pipe'}).trim();
  const active = service => compose(['ps', '-q', service]);
  const runningImage = () => docker('inspect', '-f', '{{.Image}}', active('app'));
  const previous = runningImage();
  // Use two real, schema-compatible release images, not two tags of the same image.
  // A caller may supply its actual next release; otherwise build a distinct labeled layer locally.
  let next = process.env.HUM_SERVER_NEXT_IMAGE;
  if (!next) {
    next = `hum-test-${randomUUID()}:next`;
    execFileSync('docker', ['build', '--quiet', '--platform', 'linux/amd64', '-t', next, '-'], {
      input:`FROM ${image}\nLABEL org.hum.release-drill=${next}\n`, stdio:['pipe','pipe','pipe'], timeout:120000,
    });
    t.after(() => docker('image', 'rm', next));
  }
  const current = docker('image', 'inspect', '-f', '{{.Id}}', next);
  assert.notEqual(current, previous, 'rollout must use distinct image IDs');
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
  const original = active('app');
  const plan = deploy([next, '--keys']);
  assert.ok(!plan.includes(key) && !plan.includes(alice.password));
  assert.throws(() => deploy([next, '--apply']), /--keys/);
  assert.throws(() => deploy([next, '--keys', '--identity', '--apply']), /Usage/);
  assert.throws(() => deploy([current, '--keys', '--rollback-from', previous, '--apply']), /previous image/i);
  assert.equal(active('app'), original);
  deploy([next, '--keys', '--apply']);
  const replacement = active('app'), proxy = active('proxy');
  assert.notEqual(replacement, original);
  assert.equal(runningImage(), current);
  const rollback = [previous, '--rollback-from', current, '--keys'];
  assert.match(deploy(rollback), /preview only/i);
  assert.throws(() => deploy([previous.slice(0, 19), '--rollback-from', current, '--keys', '--apply']), /full image ID/i);
  assert.throws(() => deploy([previous, '--rollback-from', previous, '--keys', '--apply']), /current image/i);
  assert.throws(() => deploy([current, '--rollback-from', current, '--keys', '--apply']), /previous image/i);
  assert.throws(() => deploy([previous, '--rollback-from', current, '--apply']), /--keys/);
  assert.throws(() => deploy([...rollback, '--apply'], {HUM_DATABASE:'/var/lib/hum/other.sqlite'}), /configuration/i);
  // Atomic rotation changes the host file without changing the path or the live bind mount.
  const keys = join(dir, 'keys');
  await chmod(keys, 0o400);
  try { assert.throws(() => deploy(rollback), /secret files/i); }
  finally { await chmod(keys, 0o444); }
  await rename(keys, keys + '.saved');
  try {
    await writeFile(keys, await readFile(keys + '.saved'), {mode:0o600});
    execFileSync('./hum', ['key','bob',keys], {stdio:'pipe'});
    assert.throws(() => deploy([...rollback, '--apply']), /secret files/i);
  } finally { await rename(keys + '.saved', keys); }
  assert.equal(active('app'), replacement);
  assert.equal(active('proxy'), proxy);
  await openReleasePage(owner, origin);
  await signIn(owner);
  await owner.getByText(title, {exact:true}).waitFor();
  const during = 'Written on the candidate';
  await input.fill(during);
  await input.press('Enter');
  await owner.getByText(during, {exact:true}).waitFor();
  compose(['stop', 'app']); // Roll back even if the candidate is no longer serving.
  assert.match(deploy(rollback), /preview only/i);
  assert.equal(active('app'), '');
  deploy([...rollback, '--apply']);
  assert.notEqual(active('app'), replacement);
  assert.equal(runningImage(), previous);
  assert.throws(() => deploy([...rollback, '--apply']), /current image/i);
  assert.equal(active('proxy'), proxy);
  assert.equal((await challenge(origin, compose(['exec', '-T', 'proxy', 'cat', '/data/caddy/pki/authorities/local/root.crt'])))[0], 401);
  await openReleasePage(owner, origin);
  await signIn(owner);
  await owner.getByText(title, {exact: true}).waitFor();
  await owner.getByRole('link', {name: 'View JSON'}).click();
  const tasks = JSON.parse(await owner.locator('body').innerText());
  assert.deepEqual(tasks.slice(2), [{id:3, title, done:false}, {id:4, title:during, done:false}]);
});
