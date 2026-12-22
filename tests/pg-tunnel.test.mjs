import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {access, chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const image = 'postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325';
const docker = async (...args) => (await exec('docker', args)).stdout.trim();

test('connector rejects partial credentials and unsafe key permissions before using Docker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hum-pg-file-check-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const secret = join(dir, 'password');
  const key = join(dir, 'key');
  await writeFile(secret, 'test', {mode:0o400});
  await writeFile(key, 'test');
  await chmod(key, 0o666);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HUM_')));
  const reject = (extra, expected) => assert.rejects(exec('bash', ['host/pg-tunnel.sh', 'up', 'unused'], {
    env:{...env, HUM_PG_HOST:'primary', HUM_PG_USER:'hum', HUM_PG_DATABASE:'hum', HUM_PG_CA_FILE:secret, HUM_PG_PASSWORD_FILE:secret, ...extra},
  }), e => e.code === 1 && expected.test(e.stderr));
  await reject({HUM_PG_CLIENT_CERT_FILE:secret}, /Set both/);
  await reject({HUM_PG_CLIENT_KEY_FILE:key}, /Set both/);
  await reject({HUM_PG_CLIENT_CERT_FILE:'', HUM_PG_CLIENT_KEY_FILE:''}, /Set both/);
  await reject({HUM_PG_CLIENT_CERT_FILE:secret, HUM_PG_CLIENT_KEY_FILE:key}, /private secret file/);
  await reject({HUM_PG_FALLBACK_HOST:''}, /HUM_PG_FALLBACK_HOST/);
  await reject({HUM_PG_FALLBACK_HOST:'alternate,primary'}, /HUM_PG_FALLBACK_HOST/);
});

// No external database URL, host port for PostgreSQL, or application build. Run with the prebuilt records API.
test('native SQL over verified TLS and SCRAM', {skip: process.env.HUM_TEST_NATIVE_TLS !== '1', timeout: 240000}, async t => {
  await access('.hum/bin/examples/api/api');
  const dir = await mkdtemp(join(tmpdir(), 'hum-pg-tls-'));
  const name = `test-${randomBytes(6).toString('hex')}`;
  const network = `hum-${name}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUM_')));
  const config = {HUM_PG_HOST:'primary', HUM_PG_USER:'hum', HUM_PG_DATABASE:'hum', HUM_PG_NETWORK:network,
    HUM_PG_CA_FILE:join(dir, 'ca.crt'), HUM_PG_PASSWORD_FILE:join(dir, 'password')};
  const tunnel = async (action, extra) => (await exec('./hum', ['pg-tunnel', action, name], {env:{...env, ...config, ...extra}})).stdout.trim();
  const clientAuth = {HUM_PG_CLIENT_CERT_FILE:join(dir, 'client.crt'), HUM_PG_CLIENT_KEY_FILE:join(dir, 'client.key')};
  let pg, alternate, net, socket, app, exited;
  t.after(async () => {
    try {
      if (app) { app.kill('SIGTERM'); await exited; }
    } finally {
      try { if (socket) await tunnel('down'); } finally {
        try { if (pg || alternate) await docker('rm', '-fv', ...[pg, alternate].filter(Boolean)); } finally {
          try { if (net) await docker('network', 'rm', network); } finally { await rm(dir, {recursive:true, force:true}); }
        }
      }
    }
  });
  const openssl = (...args) => exec('openssl', args, {cwd:dir});
  for (const ca of ['ca', 'other']) {
    await openssl('req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${ca}`,
      '-keyout', `${ca}.key`, '-out', `${ca}.crt`);
  }
  for (const [file, cn, ext, serial] of [
    ['server', 'primary', 'subjectAltName=DNS:primary\nextendedKeyUsage=serverAuth', '2'],
    ['alternate', 'alternate', 'subjectAltName=DNS:alternate\nextendedKeyUsage=serverAuth', '3'],
    ['client', 'hum', 'extendedKeyUsage=clientAuth', '4'], ['wrong-role', 'other-role', 'extendedKeyUsage=clientAuth', '5'],
  ]) {
    await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${cn}`, '-keyout', `${file}.key`, '-out', `${file}.csr`);
    await writeFile(join(dir, 'extensions'), `${ext}\n`);
    await openssl('x509', '-req', '-in', `${file}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', serial,
      '-days', '2', '-extfile', 'extensions', '-out', `${file}.crt`);
    await chmod(join(dir, `${file}.crt`), 0o444);
    if (file === 'client' || file === 'wrong-role') await chmod(join(dir, `${file}.key`), 0o444);
  }
  const password = ` !a'\\:${randomBytes(24).toString('hex')} `;
  for (const [file, value] of [['password', password], ['admin', randomBytes(32).toString('hex')], ['incorrect', 'not the credential']]) {
    await writeFile(join(dir, file), `${value}\n`);
    await chmod(join(dir, file), 0o444); // Only the owner can traverse dir. Mounted files must be readable by each unprivileged UID.
  }
  await writeFile(join(dir, 'pg_hba.conf'), 'local all all trust\nhost hum no_scram all trust\nhostssl hum hum all scram-sha-256 clientcert=verify-full\nhostssl all all all scram-sha-256\n');
  await writeFile(join(dir, 'alternate.conf'), 'local all all trust\nhostssl all all all scram-sha-256\n');
  for (const file of ['pg_hba.conf', 'alternate.conf', 'ca.crt', 'other.crt']) await chmod(join(dir, file), 0o444);
  net = await docker('network', 'create', '--internal', network);
  const server = (host, cert, hba, aliases = []) => docker('run', '-d', '--network', network, '--network-alias', host, ...aliases,
    ...[`${cert}.key`, `${cert}.crt`, hba, 'password', 'admin', 'ca.crt'].flatMap(file => ['--mount', `type=bind,src=${join(dir,file)},dst=/inputs/${file},readonly`]),
    '-e', 'POSTGRES_PASSWORD_FILE=/inputs/admin', '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256', '--entrypoint', 'sh', image,
    '-ec', `cp /inputs/${cert}.key /tmp/db.key; chown postgres /tmp/db.key; chmod 600 /tmp/db.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/inputs/${cert}.crt -c ssl_key_file=/tmp/db.key -c hba_file=/inputs/${hba} ${host === 'primary' ? '-c ssl_ca_file=/inputs/ca.crt' : ''}`);
  pg = await server('primary', 'server', 'pg_hba.conf', ['--network-alias', 'incorrect-name']);
  alternate = await server('alternate', 'alternate', 'alternate.conf', ['--network-alias', 'incorrect-alternate']);
  const sql = (id, ...args) => docker('exec', id, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args);
  const db = q => sql(pg, '-d', 'hum', '-c', q);
  for (const id of [pg, alternate]) {
    await docker('exec', id, 'timeout', '35', 'sh', '-ec', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q; do sleep .1; done');
    // Format inside PostgreSQL, not in argv or the test log. Preserve spaces in the password.
    await sql(id, '-c', `DO $$BEGIN EXECUTE format('CREATE ROLE hum LOGIN PASSWORD %L', rtrim(pg_read_file('/inputs/password'), chr(10))); END$$`,
      '-c', 'CREATE DATABASE hum OWNER hum', '-c', 'CREATE ROLE no_scram LOGIN', '-c', 'CREATE ROLE alternate_login LOGIN');
  }
  await sql(alternate, '-c', `DO $$BEGIN EXECUTE format('ALTER ROLE alternate_login PASSWORD %L', rtrim(pg_read_file('/inputs/password'), chr(10))); END$$`);
  await sql(pg, '-c', 'ALTER ROLE hum SET search_path = pg_catalog',
    '-c', 'ALTER ROLE hum SET standard_conforming_strings = off', '-c', 'ALTER ROLE hum SET statement_timeout = 1');
  // First prove the destination that a mistaken retry could reach really accepts these credentials.
  for (const options of [
    {HUM_PG_HOST:'alternate'}, {HUM_PG_HOST:'missing.invalid.', HUM_PG_FALLBACK_HOST:'alternate', HUM_PG_USER:'alternate_login'},
    {...clientAuth, HUM_PG_FALLBACK_HOST:'alternate'},
  ]) {
    socket = await tunnel('up', options);
    await tunnel('down');
    socket = undefined;
  }
  for (const [override, expected] of [
    [{...clientAuth, HUM_PG_CLIENT_KEY_FILE:join(dir, 'wrong-role.key')}, /cannot load mounted client certificate and key pair/],
    [{HUM_PG_FALLBACK_HOST:'PRIMARY.'}, /distinct fallback/],
  ]) {
    await assert.rejects(async () => { socket = await tunnel('up', override); },
      e => expected.test(e.stderr) && !e.stderr.includes(password));
  }
  for (const [problem, override] of [
    ['untrusted CA', {...clientAuth, HUM_PG_CA_FILE:join(dir, 'other.crt')}],
    ['primary hostname mismatch', {HUM_PG_HOST:'incorrect-alternate', HUM_PG_FALLBACK_HOST:'alternate'}],
    ['alternate hostname mismatch', {...clientAuth, HUM_PG_HOST:'127.0.0.1', HUM_PG_FALLBACK_HOST:'incorrect-name'}],
    ['incorrect password despite usable alternate', {HUM_PG_USER:'alternate_login', HUM_PG_FALLBACK_HOST:'alternate'}],
    ['incorrect password with valid client certificate', {...clientAuth, HUM_PG_PASSWORD_FILE:join(dir, 'incorrect')}],
    ['trust instead of SCRAM', {HUM_PG_USER:'no_scram'}],
    ['client certificate required by server', {HUM_PG_FALLBACK_HOST:'alternate'}],
    ['client certificate required by connector', {...clientAuth, HUM_PG_HOST:'alternate', HUM_PG_FALLBACK_HOST:'primary'}],
    ['client certificate for wrong role', {HUM_PG_CLIENT_CERT_FILE:join(dir, 'wrong-role.crt'), HUM_PG_CLIENT_KEY_FILE:join(dir, 'wrong-role.key')}],
  ]) {
    await assert.rejects(async () => { socket = await tunnel('up', override); },
      e => /upstream connection refused/.test(e.stderr) && !e.stderr.includes(password), problem);
  }
  assert.equal(await db("SELECT to_regclass('public.hum_migrations') IS NULL"), 't');
  // No server listens on the connector's own loopback. Probe and application sessions must independently fail over.
  socket = await tunnel('up', {...clientAuth, HUM_PG_HOST:'127.0.0.1', HUM_PG_FALLBACK_HOST:'primary'});
  assert.equal(await tunnel('socket'), socket);
  const migrate = (...flags) => exec('./hum', ['migrate','--native','examples/api',...flags], {env:{...env,HUM_NATIVE_PG_TUNNEL:name}});
  assert.match((await migrate('--status')).stdout, /0 applied, 1 pending/);
  await assert.rejects(migrate('--check'), {code:2});
  assert.equal(await db("SELECT to_regclass('public.hum_migrations') IS NULL"), 't');
  await migrate();
  assert.match((await migrate('--check')).stdout, /1 applied, 0 pending/);
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const start = async (options = {HUM_NATIVE_PG_SOCKET:socket}) => {
    app = spawn('./hum', ['native', 'examples/api', String(port)], {
      env:{...env, ...options}, stdio:['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    app.stderr.on('data', data => { log = (log + data).slice(-4096); });
    exited = once(app, 'close');
    const deadline = Date.now() + 15000;
    for (;;) {
      if (app.exitCode !== null || Date.now() > deadline) assert.fail(`Native API did not start: ${log}`);
      try { if ((await fetch(url, {signal:AbortSignal.timeout(1000)})).ok) return; } catch {}
      await delay(50);
    }
  };
  await start();
  await assert.rejects(tunnel('down'), /Remove application containers/);
  const bridge = `hum-pg-${name}`;
  const containers = JSON.parse(await docker('inspect', ...(await docker('ps', '-q', '--filter', `volume=${socket}`)).split('\n')));
  const client = containers.find(c => c.Name !== `/${bridge}`);
  const mounts = containers.find(c => c.Name === `/${bridge}`).Mounts;
  assert.equal(client.Mounts.find(m => m.Destination === '/pg').RW, false);
  for (const dest of ['/run/password', '/run/client.crt', '/run/client.key']) {
    const secret = mounts.find(m => m.Destination === dest);
    assert.equal(secret.RW, false);
    assert.equal(client.Mounts.some(m => m.Source === secret.Source || secret.Source.startsWith(m.Source + '/')), false);
  }
  for (const c of containers) {
    assert.equal([...c.Config.Env, ...(c.Config.Cmd ?? []), ...(c.Config.Entrypoint ?? [])].some(v => v.includes(password)), false);
  }
  assert.equal(await db(`SELECT count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE ssl AND client_dn='/CN=hum' AND usename='hum' AND datname='hum' AND application_name='hum-native'`), '1');
  await db(`CREATE FUNCTION verify_native_settings() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF current_setting('search_path') <> 'public' OR current_setting('standard_conforming_strings') <> 'on'
      OR current_setting('statement_timeout') <> '5s' OR current_setting('lock_timeout') <> '2s'
      OR current_setting('client_encoding') <> 'UTF8' THEN RAISE EXCEPTION 'lost session settings'; END IF;
    RETURN NEW; END $$; CREATE TRIGGER verify_settings BEFORE INSERT ON hum_records FOR EACH ROW EXECUTE FUNCTION verify_native_settings()`);
  const body = 'rôle \\ verified';
  const route = `${url}/records/tls`;
  assert.equal((await fetch(route, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({body})})).status, 201);
  assert.equal(await db("SELECT body FROM hum_records WHERE record_key='tls'"), body);
  // A restarted connector cannot resume an old transaction; only a later request may reconnect.
  await docker('restart', `hum-pg-${name}`);
  await docker('exec', `hum-pg-${name}`, '/pg-tunnel', 'wait');
  assert.equal((await fetch(route)).status, 503);
  assert.deepEqual(await (await fetch(route)).json(), {key:'tls', revision:1, body});
  app.kill('SIGTERM');
  await exited;
  await start({HUM_NATIVE_PG_TUNNEL:name, HUM_NATIVE_WORKERS:'4', HUM_NATIVE_PG_POOL:'3', HUM_NATIVE_PG_READERS:'2'});
  const split = `${url}/records/split`;
  assert.equal((await fetch(split, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({body})})).status, 201);
  assert.deepEqual(await (await fetch(split)).json(), {key:'split', revision:1, body});
  assert.equal(await db(`SELECT application_name, ssl, count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE usename='hum' AND datname='hum' GROUP BY 1,2 ORDER BY 1`), 'hum-native-reader|t|2\nhum-native-writer|t|1');
  app.kill('SIGTERM');
  await exited;
  await start({HUM_NATIVE_PG_TUNNEL:name, HUM_NATIVE_WORKERS:'4', HUM_NATIVE_PG_POOL:'3', HUM_NATIVE_PG_READERS:'2', HUM_NATIVE_PG_BURST:'1'});
  assert.deepEqual(await (await fetch(split)).json(), {key:'split', revision:1, body});
  assert.equal(await db(`SELECT application_name, ssl, count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE usename='hum' AND datname='hum' GROUP BY 1,2 ORDER BY 1`), 'hum-native-flex|t|1\nhum-native-reader|t|1\nhum-native-writer|t|1');
  // The per-session label must not change the connector's default configuration.
  app.kill('SIGTERM');
  await exited;
  await start();
  assert.deepEqual(await (await fetch(split)).json(), {key:'split', revision:1, body});
  assert.equal(await db(`SELECT application_name, ssl FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE usename='hum' AND datname='hum'`), 'hum-native|t');
  // Kill the upstream mid-statement. Sequences survive rollback and expose a replay even if it also fails.
  await db(`CREATE SEQUENCE attempts; GRANT USAGE ON SEQUENCE attempts TO hum;
    CREATE FUNCTION disconnect_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('attempts') = 1 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END $$;
    CREATE TRIGGER disconnect_once BEFORE INSERT ON hum_records FOR EACH ROW EXECUTE FUNCTION disconnect_once()`);
  assert.equal((await fetch(`${url}/records/lost`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({body})})).status, 503);
  assert.equal(await db("SELECT last_value, is_called, (SELECT count(*) FROM hum_records WHERE record_key='lost') FROM attempts"), '1|t|0');
  const {stdout, stderr} = await exec('docker', ['logs', bridge]);
  assert.equal((stdout + stderr).includes(password), false);
  app.kill('SIGTERM');
  await exited;
  app = undefined;
  await docker('stop', bridge);
  await assert.rejects(tunnel('socket'), /not running/);
  await tunnel('down');
  const removed = socket;
  socket = undefined;
  await assert.rejects(docker('volume', 'inspect', removed), /no such volume/i);
});
