import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const generator = fileURLToPath(new URL('../hum', import.meta.url));
const args = ['resource', 'tickets', 'title:text', 'priority:integer', 'active:bool'];
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hum native generate '));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const cwd = join(root, 'output'), bin = join(root, 'bin');
  mkdirSync(cwd); mkdirSync(bin);
  // A real shell and the scaffold's POSIX utilities, but no node, npm or docker.
  for (const cmd of ['awk','bash','cat','chmod','dirname','ln','mkdir','mv','rm','rmdir','sed']) {
    symlinkSync(existsSync(`/bin/${cmd}`) ? `/bin/${cmd}` : `/usr/bin/${cmd}`, join(bin, cmd));
  }
  return {cwd, run:(...a) => spawnSync('/bin/bash', [generator,'generate',...a], {cwd, env:{PATH:bin}, encoding:'utf8'})};
}

test('preview works without Node or Docker and never reserves the name', t => {
  const {cwd,run} = workspace(t);
  const result = run(...args, '--dry-run', '--ci');
  assert.equal(result.status, 0, result.stderr);
  for (const hint of ['POST /tickets','app/src/custom_api.rt','.github/workflows/hum.yml']) assert.ok(result.stdout.includes(hint), hint);
  assert.deepEqual(readdirSync(cwd), []);
});

test('the generated SQLite schema enforces the documented field ranges', t => {
  const {cwd,run} = workspace(t);
  const result = run(...args, '--ci');
  assert.equal(result.status, 0, result.stderr);
  const app = join(cwd, 'tickets');
  assert.ok(statSync(join(app, 'hum')).mode & 0o100);
  for (const f of ['app/src/custom_api.rt','.github/workflows/hum.yml']) assert.ok(statSync(join(app,f)).isFile(), f);
  for (const f of ['package.json','host/new.mjs','host/sql.mjs','.env']) assert.equal(existsSync(join(app,f)),false,f);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(join(app,'app/src/schema.sql'),'utf8'));
  const insert = db.prepare('INSERT INTO resource_tickets (id,revision,field_title,field_priority,field_active) VALUES (?,?,?,?,?)');
  insert.run(1,1,'Last seat',-2147483648,0);
  insert.run(2,2147483647,'a'.repeat(200),2147483647,1);
  for (const row of [[0,1,'A',1,0],[3,0,'A',1,0],[3,1,'',1,0],[3,1,'a'.repeat(201),1,0],
    [3,1,new Uint8Array([65]),1,0],[3,1,'A',1.5,0],[3,1,'A',2147483648,0],[3,1,'A',1,2]]) {
    assert.throws(() => insert.run(...row), /constraint/i);
  }
});

test('invalid declarations and unsupported modes fail before creating any files', t => {
  const {cwd,run} = workspace(t);
  for (const a of [['models','tracker','schema.json','--native'], ['resource','../escape','x:bool','--native'],
    ['resource','docs','x:bool','--native'], ['resource','orders','x$(touch hacked):text','--native'],
    ['resource','orders','id:integer','--native'], ['resource','orders','x:text','x:bool','--native'],
    ['resource','orders','x:ref:projects','--native'], ['resource','orders','x:text','--native','--ci','--ci'],
    ['resource','orders','x:text','--hosted'],
    ['resource','orders',...Array.from({length:13},(_,i)=>`f${i}:text`),'--native']]) {
    assert.notEqual(run(...a).status, 0, String(a));
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test('existing contents and dangling symlinks survive real and dry runs', t => {
  const {cwd,run} = workspace(t);
  mkdirSync(join(cwd,'owned')); writeFileSync(join(cwd,'owned','note'),'keep');
  symlinkSync('absent',join(cwd,'dangling'));
  for (const name of ['owned','dangling']) for (const options of [[],['--dry-run']]) {
    const result = run('resource', name, 'x:bool', '--native', ...options);
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/already exists/i);
  }
  assert.deepEqual(readdirSync(join(cwd,'owned')),['note']);
  assert.equal(readFileSync(join(cwd,'owned','note'),'utf8'),'keep');
  assert.equal(readlinkSync(join(cwd,'dangling')),'absent');
});
