import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmod, mkdtemp, readdir, rm, symlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const run = promisify(execFile);
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));
const migrate = (env, ...flags) => run('./hum', ['migrate','--native','examples/dispatch', ...flags], {env});
async function state(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hum native sqlite '));
  t.after(() => rm(dir, {recursive:true,force:true}));
  return dir;
}

async function serve(t, env) {
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const {port} = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn('./hum', ['native','examples/dispatch',String(port)], {
    env:{...env,HUM_NATIVE_WORKERS:'4'}, stdio:['ignore','ignore','pipe'],
  });
  let log = '';
  child.stderr.setEncoding('utf8').on('data', data => { log = (log + data).slice(-2048); });
  const done = once(child, 'close');
  t.after(async () => { child.kill(); await done; });
  const deadline = Date.now() + 20000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    try {
      const res = await fetch(base + '/', {signal:AbortSignal.timeout(3000)});
      assert.equal(res.status,200);
      assert.match(await res.text(), /Dispatch/);
      return base + '/api/notes';
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      await delay(50);
    }
  }
  throw Error('SQLite listener did not start: ' + log);
}

const json = (method, value) => ({method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)});

test('native SQLite inspects without creating, rolls back a late conflict, and reopens the exact committed data', async t => {
  const dir = await state(t), env = {...clean,HUM_NATIVE_SQLITE:dir};
  const manifest = JSON.parse((await migrate(clean,'--manifest')).stdout);
  assert.deepEqual(manifest.map(s => s.id), ['notes','sequence','first-id','handoff']);
  assert.match((await migrate(env,'--status')).stdout, /0 applied, 4 pending/);
  assert.deepEqual(JSON.parse((await migrate(env,'--plan')).stdout), {applied:0, pending:manifest});
  await assert.rejects(migrate(env,'--check'), e => e.code === 2 && /pending\tnotes/.test(e.stdout));
  assert.deepEqual(await readdir(dir), []);
  assert.match((await migrate(env)).stdout, /4 applied, 0 pending/);
  await migrate(env,'--check');
  assert.deepEqual(JSON.parse((await migrate(env,'--plan')).stdout), {applied:4, pending:[]});
  const text = 'Preserve 007, café & <raw>.';
  await t.test('no partial batch, even after the first update matched', async t => {
    const api = await serve(t, env);
    const rows = async () => (await fetch(api)).json();
    const before = await rows();
    assert.equal((await fetch(api,json('PATCH',[{id:2,status:'resolved'},{id:99,status:'resolved'}]))).status,409);
    assert.deepEqual(await rows(), before);
    const add = await fetch(api,json('POST',{body:text}));
    assert.equal(add.status,201);
    assert.deepEqual(await add.json(), {id:4,body:text,author:null,status:'open'});
    assert.equal((await fetch(api,json('PATCH',[{id:2,status:'resolved'},{id:4,status:'resolved'}]))).status,204);
  });
  await t.test('an independent process can read the committed row', async t => {
    const api = await serve(t,env);
    const rows = await (await fetch(api)).json();
    assert.deepEqual(rows.find(r => r.id === 4), {id:4,body:text,author:null,status:'resolved'});
    assert.equal(rows.find(r => r.id === 2).status,'resolved');
  });
  const db = new DatabaseSync(join(dir,'app.sqlite'));
  try {
    assert.deepEqual(db.prepare('SELECT id, sql FROM hum_migrations ORDER BY step').all().map(row => ({...row})), manifest);
    assert.equal(db.prepare('SELECT body FROM notes WHERE id=4').get().body, text);
    db.exec("UPDATE hum_migrations SET sql = sql || ' ' WHERE step=1");
  } finally { db.close(); }
  for (const mode of [['--status'],['--check'],['--plan'],[]]) await assert.rejects(migrate(env,...mode), /SQLite database/);
});

test('native storage never implicitly selects or modifies another database', async t => {
  const dir = await state(t), alias = join(dir,'alias');
  await symlink(dir,alias);
  const env = {...clean,HUM_NATIVE_SQLITE:dir};
  for (const settings of [{HUM_NATIVE_STORE:dir},{HUM_NATIVE_PG_SOCKET:'other'},{HUM_DATABASE:join(dir,'wrong')},{HUM_NATIVE_SQLITE:alias}]) {
    await assert.rejects(migrate({...env,...settings}), {code:2});
  }
  await assert.rejects(run('./hum',['migrate','examples/dispatch'],{env}), /migrate --native/);
  await chmod(dir,0o755);
  await assert.rejects(migrate(env), /0700/);
  assert.deepEqual(await readdir(dir), ['alias']);
});
