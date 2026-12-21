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
  let pg, net, socket, app, exited;
  t.after(async () => {
    try {
      if (app) { app.kill('SIGTERM'); await exited; }
    } finally {
      try { if (socket) await tunnel('down'); } finally {
        try { if (pg) await docker('rm', '-fv', pg); } finally {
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
  await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=primary', '-keyout', 'server.key', '-out', 'server.csr');
  await writeFile(join(dir, 'extensions'), 'subjectAltName=DNS:primary\nextendedKeyUsage=serverAuth\n');
  await openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '2',
    '-days', '2', '-extfile', 'extensions', '-out', 'server.crt');
  const password = ` !a'\\:${randomBytes(24).toString('hex')} `;
  for (const [file, value] of [['password', password], ['admin', randomBytes(32).toString('hex')], ['incorrect', 'not the credential']]) {
    await writeFile(join(dir, file), `${value}\n`);
    await chmod(join(dir, file), 0o444); // Only the owner can traverse dir. Mounted files must be readable by each unprivileged UID.
  }
  await writeFile(join(dir, 'pg_hba.conf'), 'local all all trust\nhost hum no_scram all trust\nhost all all all scram-sha-256\n');
  for (const file of ['pg_hba.conf', 'ca.crt', 'other.crt', 'server.crt']) await chmod(join(dir, file), 0o444);
  net = await docker('network', 'create', '--internal', network);
  pg = await docker('run', '-d', '--network', network, '--network-alias', 'primary', '--network-alias', 'incorrect-name',
    ...['server.key', 'server.crt', 'pg_hba.conf', 'password', 'admin'].flatMap(file => ['--mount', `type=bind,src=${join(dir,file)},dst=/inputs/${file},readonly`]),
    '-e', 'POSTGRES_PASSWORD_FILE=/inputs/admin', '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256', '--entrypoint', 'sh', image,
    '-ec', 'cp /inputs/server.key /tmp/db.key; chown postgres /tmp/db.key; chmod 600 /tmp/db.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/inputs/server.crt -c ssl_key_file=/tmp/db.key -c hba_file=/inputs/pg_hba.conf');
  await docker('exec', pg, 'timeout', '35', 'sh', '-ec', 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q; do sleep .1; done');
  const sql = (...args) => docker('exec', pg, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', ...args);
  const db = q => sql('-d', 'hum', '-c', q);
  // Format inside PostgreSQL, not in argv or the test log. Strip the file newline only, not spaces in the password.
  await sql('-c', `DO $$BEGIN EXECUTE format('CREATE ROLE hum LOGIN PASSWORD %L', rtrim(pg_read_file('/inputs/password'), chr(10))); END$$`,
    '-c', 'CREATE ROLE no_scram LOGIN', '-c', 'CREATE DATABASE hum OWNER hum', '-c', 'ALTER ROLE hum SET search_path = pg_catalog',
    '-c', 'ALTER ROLE hum SET standard_conforming_strings = off', '-c', 'ALTER ROLE hum SET statement_timeout = 1');
  for (const [problem, override] of [
    ['untrusted CA', {HUM_PG_CA_FILE:join(dir, 'other.crt')}], ['hostname mismatch', {HUM_PG_HOST:'incorrect-name'}],
    ['incorrect password', {HUM_PG_PASSWORD_FILE:join(dir, 'incorrect')}], ['trust instead of SCRAM', {HUM_PG_USER:'no_scram'}],
  ]) {
    await assert.rejects(async () => { socket = await tunnel('up', override); },
      e => /upstream connection refused/.test(e.stderr) && !e.stderr.includes(password), problem);
  }
  assert.equal(await db("SELECT to_regclass('public.hum_migrations') IS NULL"), 't');
  socket = await tunnel('up');
  assert.equal(await tunnel('socket'), socket);
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const start = async options => {
    app = spawn('./hum', ['native', 'examples/api', String(port)], {
      env:{...env, HUM_NATIVE_PG_SOCKET:socket, ...options}, stdio:['ignore', 'ignore', 'pipe'],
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
  const secret = containers.find(c => c.Name === `/${bridge}`).Mounts.find(m => m.Destination === '/run/password');
  assert.equal(secret.RW, false);
  assert.equal(client.Mounts.find(m => m.Destination === '/pg').RW, false);
  assert.equal(client.Mounts.some(m => m.Source === secret.Source || secret.Source.startsWith(m.Source + '/')), false);
  for (const c of containers) {
    assert.equal([...c.Config.Env, ...(c.Config.Cmd ?? []), ...(c.Config.Entrypoint ?? [])].some(v => v.includes(password)), false);
  }
  assert.equal(await db(`SELECT count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE ssl AND usename='hum' AND datname='hum' AND application_name='hum-native'`), '1');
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
  await start({HUM_NATIVE_WORKERS:'4', HUM_NATIVE_PG_POOL:'3', HUM_NATIVE_PG_READERS:'2'});
  const split = `${url}/records/split`;
  assert.equal((await fetch(split, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({body})})).status, 201);
  assert.deepEqual(await (await fetch(split)).json(), {key:'split', revision:1, body});
  assert.equal(await db(`SELECT application_name, ssl, count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE usename='hum' AND datname='hum' GROUP BY 1,2 ORDER BY 1`), 'hum-native-reader|t|2\nhum-native-writer|t|1');
  // The per-session label must not change the connector's default configuration.
  app.kill('SIGTERM');
  await exited;
  await start();
  assert.deepEqual(await (await fetch(split)).json(), {key:'split', revision:1, body});
  assert.equal(await db(`SELECT application_name, ssl FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
    WHERE usename='hum' AND datname='hum'`), 'hum-native|t');
  const {stdout, stderr} = await exec('docker', ['logs', bridge]);
  assert.equal((stdout + stderr).includes(password), false);
  app.kill('SIGTERM');
  await exited;
  app = undefined;
  await tunnel('down');
  const removed = socket;
  socket = undefined;
  await assert.rejects(docker('volume', 'inspect', removed), /no such volume/i);
});
