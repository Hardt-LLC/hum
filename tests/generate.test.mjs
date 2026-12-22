import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliFiles } from '../host/new.mjs';
import { openSql } from '../host/sql.mjs';
import { renderModelHistory } from '../host/generate.mjs';

const generator = fileURLToPath(new URL('../host/generate.mjs', import.meta.url));
const tickets = ['resource', 'tickets', 'title:text', 'priority:integer', 'active:bool'];
const models = {models:[
  {name:'projects', fields:['title:text']},
  {name:'tasks', fields:['title:text', 'done:bool', 'project_id:ref:projects']},
]};
function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hum-resource-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  return cwd;
}
function cli(cwd, ...args) {
  return spawnSync(process.execPath, [generator, ...args], {cwd, encoding:'utf8', env:{...process.env, HUM_DATABASE:join(cwd,'data.sqlite')}});
}

test('preview describes the API and optional workflow without claiming a destination', t => {
  const cwd = workspace(t);
  const preview = cli(cwd, ...tickets, '--dry-run', '--ci');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /POST \/tickets/);
  assert.match(preview.stdout, /tests\/resource\.test\.mjs/);
  assert.match(preview.stdout, /app\/src\/custom_api\.rt/);
  assert.match(preview.stdout, /\.github\/workflows\/hum\.yml/);
  assert.deepEqual(readdirSync(cwd), []);
  const help = cli(cwd, '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /field.*type/i);
});

test('invalid names, ambiguous fields and bad flags cannot create a partial application', t => {
  const cwd = workspace(t);
  for (const [args, hint] of [
    [['other', 'tickets', 'x:text'], /resource/i], [['resource', '../outside', 'x:text'], /name/i],
    [['resource', 'team/work', 'x:text'], /name/i], [['resource', 'healthz', 'x:text'], /reserved/i],
    [['resource', 'con', 'x:text'], /reserved/i], [['resource', 'docs', 'x:text'], /reserved/i],
    [['resource', 'tickets', 'select:integer'], /reserved/i],
    [['resource', 'tickets', 'id:integer'], /reserved/i], [['resource', 'tickets', 'revision:bool'], /reserved/i],
    [['resource', 'tickets', 'type:text'], /reserved/i], [['resource', 'tickets', 'aa-bb:text'], /name/i],
    [['resource', 'tickets', 'x:text', 'x:bool'], /duplicate/i], [['resource', 'tickets', 'x:float'], /type/i],
    [['resource', 'tickets', 'x:text:extra'], /field/i], [['resource', 'tickets'], /field/i],
    [[...tickets, '--force'], /option/i], [[...tickets, '--ci', '--ci'], /duplicate/i],
    [['resource', 'tickets', ...Array.from({length:13}, (_, i) => `f${i}:text`)], /12/],
  ]) {
    const run = cli(cwd, ...args);
    assert.notEqual(run.status, 0, args.join(' '));
    assert.match(run.stderr, hint);
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test('model preview validates the entire declaration before creating the destination', t => {
  const cwd = workspace(t), file = join(cwd, 'schema.json');
  writeFileSync(file, JSON.stringify(models));
  const preview = cli(cwd, 'models', 'tracker', file, '--ci', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /POST \/projects/);
  assert.match(preview.stdout, /project_id:ref:projects/);
  assert.match(preview.stdout, /tests\/models\.test\.mjs/);
  assert.match(preview.stdout, /\.github\/workflows\/hum\.yml/);
  assert.deepEqual(readdirSync(cwd), ['schema.json']);
  for (const declaration of [
    '{}', '{', '{"models":[],"models":[{"name":"ok","fields":["x:text"]}]}',
    JSON.stringify({...models, extra:true}), JSON.stringify({models:[]}),
    ...[
      [models.models[0], models.models[0]], [models.models[1], models.models[0]],
      [{name:'projects', fields:['project_id:ref:projects']}],
      [{name:'../projects', fields:['x:text']}], [{name:'docs', fields:['x:text']}],
      [{name:'a', fields:['x:text'], table:'other'}], [{name:'a', fields:['x:text', 'x:bool']}],
      [{name:'a', fields:['name:text;DROP TABLE data']}], [models.models[0], {name:'tasks', fields:['size:ref:projects']}],
      [models.models[0], {name:'tasks', fields:['x:ref:bad/table']}],
      [{name:'a', fields:Array.from({length:13}, (_, i) => `f${i}:integer`)}],
    ].map(list => JSON.stringify({models:list})),
    ' '.repeat(32769) + JSON.stringify(models),
  ]) {
    writeFileSync(file, declaration);
    const result = cli(cwd, 'models', 'tracker', file);
    assert.notEqual(result.status, 0, declaration.slice(0,200));
    assert.equal(existsSync(join(cwd, 'tracker')), false);
  }
  writeFileSync(file, JSON.stringify(models));
  for (const args of [['../elsewhere', file], ['tracker', file, file], ['tracker', file, '--ci', '--ci'], ['tracker', cwd]]) {
    assert.notEqual(cli(cwd, 'models', ...args).status, 0);
  }
  symlinkSync('absent', join(cwd, 'tracker'));
  assert.notEqual(cli(cwd, 'models', 'tracker', file).status, 0);
  assert.equal(readlinkSync(join(cwd, 'tracker')), 'absent');
});
test('generation refuses occupied destinations including dangling links, even in preview', t => {
  const cwd = workspace(t);
  mkdirSync(join(cwd, 'directory'));
  writeFileSync(join(cwd, 'directory/note'), 'keep');
  writeFileSync(join(cwd, 'file'), 'unchanged');
  symlinkSync('directory', join(cwd, 'alias'));
  symlinkSync('absent', join(cwd, 'dangling'));
  for (const name of ['directory', 'file', 'alias', 'dangling']) {
    for (const flags of [[], ['--dry-run']]) {
      const result = cli(cwd, 'resource', name, 'x:text', ...flags);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /already exists/i);
    }
  }
  assert.deepEqual(readdirSync(join(cwd, 'directory')), ['note']);
  assert.equal(readFileSync(join(cwd, 'directory/note'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'unchanged');
  assert.equal(readlinkSync(join(cwd, 'alias')), 'directory');
  assert.equal(readlinkSync(join(cwd, 'dangling')), 'absent');
  assert.equal(existsSync(join(cwd, 'absent')), false);
});

function evolution(t) {
  const cwd = workspace(t), dir = join(cwd, 'tracker'), file = join(cwd, 'schema.json');
  const save = doc => writeFileSync(file, JSON.stringify(doc));
  save(models);
  const generate = (...args) => cli(cwd, 'models', 'tracker', file, ...args);
  const created = generate();
  assert.equal(created.status, 0, created.stderr);
  return {cwd, dir, file, save, generate};
}

function filesIn(dir) {
  const result = {};
  for (const entry of readdirSync(dir, {recursive:true, withFileTypes:true})) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) result[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
    if (entry.isSymbolicLink()) result[path] = 'link:' + readlinkSync(path);
  }
  return result;
}

test('model update checks and JSON plans describe only pending files without touching the project or database', t => {
  const {cwd, dir, save, generate} = evolution(t);
  const before = filesIn(dir), empty = {version:1,project:'tracker',pending:false,migrations:[],files:[],pageSizes:[]};
  const plan = (...flags) => generate('--update','--plan-json',...flags);
  const current = plan('--check');
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(current.stdout), empty);
  const [projects, tasks] = models.models;
  save({models:[{...projects,fields:[...projects.fields,'caption:text'],defaults:{caption:'Private literal'},backfill:{caption:'title'}},
    {...tasks,indexes:[['project_id','done']]}, {name:'notes',fields:['count:integer']}]});
  const check = generate('--update','--check');
  assert.equal(check.status, 2, check.stderr);
  assert.match(check.stdout, /pending/i);
  const pending = plan('--check'), preview = plan();
  assert.equal(pending.status, 2, pending.stderr);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout, pending.stdout);
  assert.doesNotMatch(pending.stdout, /Private literal|CREATE INDEX|ALTER TABLE/);
  assert.ok(!pending.stdout.includes(cwd));
  const result = JSON.parse(pending.stdout);
  assert.equal(result.pending, true);
  const migrations = ['add-8-caption','copy-9-caption','search-1-tasks','create-resource-notes','create-sequence-notes','seed-sequence-notes'];
  assert.deepEqual(result.migrations, migrations.map((id,i) => ({id,path:`app/src/migrations/${String(i+8).padStart(3,'0')}-${id}.sql`})));
  assert.deepEqual(result.pageSizes, [{model:'projects',before:46,after:23}, {model:'notes',before:null,after:64}]);
  assert.deepEqual(filesIn(dir), before);
  assert.equal(existsSync(join(cwd,'data.sqlite')), false);
  const applied = generate('--update','--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const after = filesIn(dir), changed = Object.keys(after).filter(p => after[p] !== before[p]);
  assert.deepEqual(result.files.map(f => join(dir,f.path)).sort(), changed.sort());
  for (const f of result.files) assert.equal(f.action, Object.hasOwn(before,join(dir,f.path)) ? 'edit' : 'create');
  const clean = plan('--check');
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout), empty);
  assert.equal(existsSync(join(cwd,'data.sqlite')), false);
});

test('model update checks reject drift, locked projects and invalid switches rather than reporting a valid pending plan', t => {
  const {cwd, dir, generate, save} = evolution(t), unchanged = filesIn(dir);
  for (const [flags,hint] of [[['--check'],/require.*--update/], [['--plan-json'],/require.*--update/],
    [['--update','--apply','--check'],/--apply/], [['--update','--apply','--plan-json'],/--apply/],
    [['--update','--check','--check'],/duplicate/i], [['--update','--plan-json','--plan-json'],/duplicate/i],
    [['--update','--check','--dry-run'],/--dry-run/]]) {
    const run = generate(...flags);
    assert.equal(run.status, 1, flags.join(' '));
    assert.equal(run.stdout, '');
    assert.match(run.stderr.split('\n')[0], hint);
  }
  for (const flag of ['--check','--plan-json']) assert.equal(cli(cwd,...tickets,flag).status, 1);
  const reject = hint => {
    const run = generate('--update','--check','--plan-json');
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, hint);
  };
  save({models:[models.models[0]]});
  reject(/removal/);
  save(models);
  assert.deepEqual(filesIn(dir), unchanged);
  const lock = join(dir,'.hum-models-update');
  mkdirSync(lock);
  reject(/interrupted/);
  assert.deepEqual(readdirSync(lock), []);
  rmSync(lock,{recursive:true});
  const sql = join(dir,'app/src/migrations/001-create-resource-projects.sql');
  writeFileSync(sql, 'local edits');
  reject(/modified generated file/);
  save({models:[...models.models,{name:'notes',fields:['body:text']}]});
  reject(/modified generated file/);
  assert.equal(readFileSync(sql,'utf8'), 'local edits');
});
test('model evolution preserves two migration prefixes and backfills only when SQL runs', t => {
  const {cwd, dir, save, generate} = evolution(t), database = join(cwd,'data.sqlite');
  const migrationDir = join(dir, 'app/src/migrations');
  const steps = () => readdirSync(migrationDir).sort().map(name => [name, readFileSync(join(migrationDir, name), 'utf8')]);
  let db;
  t.after(() => db?.close());
  const migrate = files => {
    db?.close(); db = undefined;
    openSql(database, files.map(([name,sql]) => ({id:name.slice(4,-4), sql}))).close();
    db = new DatabaseSync(database);
    db.exec('PRAGMA foreign_keys = ON');
  };
  const original = steps();
  migrate(original);
  db.exec("INSERT INTO resource_projects VALUES (1,3,'Old')");
  const projects = {name:'projects', fields:['title:text', 'label:text', 'priority:integer', 'active:bool'],
    defaults:{label:"Café's ?; table", priority:-3, active:false}};
  const notes = {name:'notes', fields:['task_id:ref:tasks', 'body:text'], defaults:{body:'Open'}};
  save({models:[projects, models.models[1], notes]});
  const unrelated = join(dir, 'tests/custom.test.mjs');
  writeFileSync(unrelated, 'custom');
  const baseline = filesIn(dir);
  const preview = generate('--update');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /projects\.priority/);
  assert.match(preview.stdout, /GET \/projects.*size.*46 -> 22/);
  assert.match(preview.stdout, /notes.*body:text \(default "Open"\)/);
  assert.deepEqual(filesIn(dir), baseline);
  const apply = () => {
    const result = generate('--update', '--apply');
    assert.equal(result.status, 0, result.stderr);
  };
  apply();
  assert.throws(() => db.prepare('SELECT field_label FROM resource_projects'), /no such column/i);
  const first = steps();
  assert.deepEqual(first.slice(0, original.length), original);
  migrate(first);
  assert.deepEqual({...db.prepare('SELECT * FROM resource_projects').get()},
    {id:1, revision:3, field_title:'Old', field_label:"Café's ?; table", field_priority:-3, field_active:0});
  for (const assignment of ['field_priority=0.5', 'field_active=2', "field_label=''" ]) {
    assert.throws(() => db.exec('UPDATE resource_projects SET ' + assignment), /constraint/i);
  }
  assert.throws(() => db.exec("INSERT INTO resource_notes VALUES (1,1,1,'Unknown')"), /foreign key/i);
  save({models:[{name:'projects', fields:projects.fields}, models.models[1],
    {...notes, fields:[...notes.fields,'closed:bool'], defaults:{closed:true}}]});
  apply();
  const second = steps();
  assert.deepEqual(second.slice(0, first.length), first);
  migrate(second);
  db.exec("INSERT INTO resource_tasks VALUES(1,1,'Task',1,1); INSERT INTO resource_notes(id,revision,field_task_id) VALUES (1,1,1)");
  assert.deepEqual({...db.prepare('SELECT field_closed,field_body FROM resource_notes').get()}, {field_closed:1, field_body:'Open'});
  const evolved = filesIn(dir);
  apply();
  assert.deepEqual(filesIn(dir), evolved);
  save({models:[{...projects, defaults:{priority:-2}}, models.models[1], {...notes,fields:[...notes.fields,'closed:bool']}]});
  const changedDefault = generate('--update','--apply');
  assert.notEqual(changedDefault.status, 0);
  assert.match(changedDefault.stderr, /projects\.priority/);
  assert.deepEqual(filesIn(dir), evolved);
  assert.equal(readFileSync(unrelated, 'utf8'), 'custom');
  // Copy live values, not one literal substituted into every historical record.
  db.exec("INSERT INTO resource_projects(id,revision,field_title) VALUES (2,4,'Second')");
  const copied = {...projects, fields:[...projects.fields,'caption:text'], defaults:{...projects.defaults,caption:'Untitled'}, backfill:{caption:'title'}};
  const withCaption = p => save({models:[p, models.models[1], {...notes,fields:[...notes.fields,'closed:bool']}]});
  withCaption({...copied,defaults:undefined});
  assert.match(generate('--update').stderr,/missing typed default/);
  withCaption(copied);
  apply();
  assert.throws(() => db.prepare('SELECT field_caption FROM resource_projects'), /no such column/i);
  const third = steps();
  assert.deepEqual(third.slice(0,second.length), second);
  migrate(third);
  db.exec("UPDATE resource_projects SET field_title='Renamed' WHERE id=1");
  assert.deepEqual(db.prepare('SELECT field_caption FROM resource_projects ORDER BY id').all().map(r => r.field_caption), ['Old','Second']);
  withCaption({...copied,defaults:undefined});
  assert.match(generate('--update').stdout,/No model changes/);
  withCaption({...copied,backfill:undefined});
  assert.match(generate('--update').stdout,/No model changes/);
  for (const source of ['caption','priority','label','missing']) {
    withCaption({...copied,backfill:{caption:source}});
    assert.notEqual(generate('--update','--apply').status,0,source);
    assert.deepEqual(steps(),third);
  }
});

test('a compound index can follow a backfill and survive subsequent plans without rebuilding historical indexes', t => {
  const {dir, save, generate} = evolution(t);
  const folder = join(dir, 'app/src/migrations');
  const files = () => readdirSync(folder).sort().map(file => readFileSync(join(folder, file), 'utf8'));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const initial = files();
  for (const sql of initial) db.exec(sql);
  db.exec("INSERT INTO resource_projects VALUES(1,1,'First'); INSERT INTO resource_tasks VALUES(1,1,'T',0,1)");
  const tasks = {...models.models[1], fields:[...models.models[1].fields,'priority:integer'], defaults:{priority:2}};
  const update = indexes => save({models:[models.models[0], {...tasks, indexes}]});
  const keys = ['project_id','done','priority'];
  update([keys]);
  const preview = generate('--update');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /tasks.*project_id, done, priority/);
  assert.deepEqual(files(), initial);
  const apply = generate('--update','--apply');
  assert.equal(apply.status, 0, apply.stderr);
  const indexed = files();
  assert.deepEqual(indexed.slice(0, initial.length), initial);
  for (const sql of indexed.slice(initial.length)) db.exec(sql);
  const query = 'SELECT field_priority,id FROM resource_tasks WHERE field_project_id=1 AND field_done=0 ORDER BY field_priority,id';
  assert.deepEqual({...db.prepare(query).get()}, {field_priority:2,id:1});
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all();
  assert.ok(plan.some(row => /USING COVERING INDEX/i.test(row.detail)), JSON.stringify(plan));
  update([['title'],keys]);
  assert.equal(generate('--update','--apply').status, 0);
  assert.deepEqual(files().slice(0, indexed.length), indexed);
  const unchanged = filesIn(dir);
  update([keys,['title']]);
  assert.match(generate('--update','--apply').stdout, /No model changes/);
  for (const bad of [[], [keys], [keys, keys], [['title','title']], [['missing']], [['id']], [['project_id']],
    [['done','title','priority','project_id']], [null], [['title)']], null, 'title']) {
    update(bad);
    assert.notEqual(generate('--update','--apply').status, 0, JSON.stringify(bad));
    assert.deepEqual(filesIn(dir), unchanged);
  }
});

test('admin mode belongs to a new project; an update cannot silently add it or replace a custom stylesheet', t => {
  const cwd = workspace(t);
  const file = join(cwd,'models.json'), dir = join(cwd,'desk');
  const generate = (...flags) => cli(cwd,'models','desk',file,...flags);
  writeFileSync(file, JSON.stringify(models));
  const plan = generate('--dry-run','--admin');
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /\/admin\/tasks/);
  assert.equal(existsSync(dir), false);
  assert.equal(generate('--admin').status, 0);
  const css = join(dir,'app/app.css');
  writeFileSync(css, 'body { color: navy; }');
  writeFileSync(file, JSON.stringify({models:[...models.models,{name:'labels',fields:['name:text'], indexes:[['name']]}]}));
  assert.notEqual(generate('--update','--apply','--admin').status, 0);
  assert.equal(generate('--update','--apply').status, 0);
  assert.equal(readFileSync(join(dir,'app/src/app.css'), 'utf8'), 'body { color: navy; }');
  assert.match(generate('--update').stdout, /No model changes/);
  assert.notEqual(cli(cwd, ...tickets, '--admin').status, 0);
});

test('custom admin policies cannot be discarded by an update or used on an unprotected project', t => {
  const cwd = workspace(t), file = join(cwd, 'schema.json'), dir = join(cwd, 'desk');
  const config = {role:'stock-team', title:'Inventory', labels:{done:'Received'}, columns:['done','title']};
  const save = admin => writeFileSync(file, JSON.stringify({models:[models.models[0], {...models.models[1], admin}]}));
  const generate = (...flags) => cli(cwd, 'models', 'desk', file, ...flags);
  for (const invalid of [null, {}, {role:''}, {role:'x,y'}, {role:[]}, {title:'<b>Title</b>'},
    {labels:{missing:'Value'}}, {columns:['absent']}, {columns:['title','title']}, {sql:'ORDER BY title'}]) {
    save(invalid);
    assert.notEqual(generate('--admin','--dry-run').status, 0, JSON.stringify(invalid));
  }
  save(config);
  assert.notEqual(generate('--dry-run').status, 0);
  const create = generate('--admin');
  assert.equal(create.status, 0, create.stderr);
  const layout = join(dir,'app/src/admin_layout.rt'), original = readFileSync(layout,'utf8');
  writeFileSync(layout, original + '\n// Local branding.\n');
  save({...config, role:'admin'});
  assert.notEqual(generate('--update','--apply').status, 0);
  save(undefined);
  assert.notEqual(generate('--update','--apply').status, 0);
  save({...config,title:'Inbound'});
  const screen = generate('--update','--check','--plan-json');
  assert.equal(screen.status, 2, screen.stderr);
  const plan = JSON.parse(screen.stdout);
  assert.equal(plan.pending, true);
  assert.deepEqual(plan.migrations, []);
  assert.deepEqual(plan.pageSizes, []);
  assert.doesNotMatch(screen.stdout, /Inbound|stock-team/);
  writeFileSync(file, JSON.stringify({models:[models.models[0], {...models.models[1], admin:{...config, title:'Inbound',columns:['title']}}, {name:'notes', fields:['body:text']}]}));
  const applied = generate('--update','--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(readFileSync(layout,'utf8'), original + '\n// Local branding.\n');
  assert.match(generate('--update').stdout, /No model changes/);
});

test('an additive update preserves the app-owned API and refuses to repair a missing or linked hook', t => {
  const cwd = workspace(t), file = join(cwd,'models.json');
  for (const [name, flags] of [['tracker', []], ['desk', ['--admin']]]) {
    const generate = (...args) => cli(cwd,'models',name,file,...args);
    writeFileSync(file, JSON.stringify(models));
    const created = generate(...flags);
    assert.equal(created.status, 0, created.stderr);
    const hook = join(cwd,name,'app/src/custom_api.rt');
    const original = readFileSync(hook,'utf8'), custom = original.replace('/_custom/count','/_custom/inventory');
    assert.notEqual(custom, original);
    writeFileSync(hook, custom);
    writeFileSync(file, JSON.stringify({models:[...models.models,{name:'notes',fields:['body:text']}]}));
    const update = generate('--update','--apply');
    assert.equal(update.status, 0, update.stderr);
    assert.equal(readFileSync(hook,'utf8'), custom);
    assert.equal(generate('--update','--check').status, 0);
    rmSync(hook);
    const outside = join(cwd, name + '.rt');
    writeFileSync(outside, custom);
    for (const linked of [false, true]) {
      if (linked) symlinkSync(outside,hook);
      const check = generate('--update','--check','--plan-json');
      assert.equal(check.status, 1);
      assert.equal(check.stdout, '');
      assert.match(check.stderr, /custom_api\.rt/);
      assert.equal(generate('--update','--apply').status, 1);
      if (linked) assert.equal(readlinkSync(hook), outside);
      else assert.equal(existsSync(hook), false);
    }
    assert.equal(readFileSync(outside,'utf8'), custom);
  }
});

test('alpha.20 admin and public histories stay byte-identical and never adopt a local custom_api module', t => {
  for (const [admin, digest] of [[false,'a22b1d31dfa88d9c6a06c024fa5e7bc38b7b612abb5bbf425e4726280a3f9128'],
    [2,'d6294fbc0a24fd9dc13966a9b441df749b7d6294ecb9ee3c616cb4fe598e804d']]) {
    const cwd = workspace(t), dir = join(cwd,'tracker'), file = join(cwd,'next.json');
    const [projects,tasks] = models.models;
    const events = [projects, {...tasks,...(admin ? {admin:{role:'staff'}} : {})}, {name:'projects',add:'caption:text',default:'Untitled',from:'title'}];
    const files = renderModelHistory('tracker',events,admin,4), hash = createHash('sha256');
    mkdirSync(join(dir,'app/src/migrations'),{recursive:true});
    mkdirSync(join(dir,'tests'));
    for (const [path,text] of files) {
      hash.update(path).update('\0').update(text).update('\0');
      writeFileSync(join(dir,path),text);
    }
    assert.equal(hash.digest('hex'), digest);
    const manifest = join(dir,'.hum-models.json'), hook = join(dir,'app/src/custom_api.rt');
    writeFileSync(manifest, JSON.stringify({version:4,name:'tracker',admin:Boolean(admin),events},null,2)+'\n');
    writeFileSync(hook, '// This name already belonged to the app.\n');
    writeFileSync(file, JSON.stringify({models:[{...projects,fields:['title:text','caption:text']}, events[1], {name:'notes',fields:['body:text']}]}));
    const apply = cli(cwd,'models','tracker',file,'--update','--apply');
    assert.equal(apply.status, 0, apply.stderr);
    assert.equal(JSON.parse(readFileSync(manifest)).version, 4);
    assert.equal(readFileSync(hook,'utf8'), '// This name already belonged to the app.\n');
    assert.equal(cli(cwd,'models','tracker',file,'--update','--check').status, 0);
  }
});

test('model evolution reports incompatible declarations without changing any project files', t => {
  const {dir, file, save, generate} = evolution(t), before = filesIn(dir);
  const [project, task] = models.models;
  writeFileSync(file, '{"models":[{"name":"projects","fields":["title:text","count:integer"],"defaults":{"count":1.00000000000000000001}},' + JSON.stringify(task) + ']}');
  assert.match(generate('--update','--apply').stderr, /projects\.count/);
  assert.deepEqual(filesIn(dir), before);
  for (const [declarations, hint] of [
    [[project], /tasks/],
    [[project, {...task, fields:['done:bool','project_id:ref:projects','renamed:text'], defaults:{renamed:'Text'}}], /tasks\.title/],
    [[{...project, fields:['title:bool']}, task], /projects\.title/],
    [[project, {...task, fields:['title:text','done:bool','project_id:integer']}], /tasks\.project_id/],
    [[project, {...task, fields:[...task.fields,'other:ref:projects']}], /tasks\.other/],
    ...[undefined, null, '1', 1.5, 2147483648].map(value => [[{...project, fields:[...project.fields,'count:integer'],
      ...(value === undefined ? {} : {defaults:{count:value}})}, task], /projects\.count/]),
    [[{...project, fields:[...project.fields,'done:bool'], defaults:{done:1}}, task], /projects\.done/],
    ...[' ', 'x'.repeat(201), '\ud800', 'a\0b'].map(value => [[{...project, fields:[...project.fields,'label:text'], defaults:{label:value}}, task], /projects\.label/]),
  ]) {
    save({models:declarations});
    const result = generate('--update', '--apply');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, hint);
    assert.deepEqual(filesIn(dir), before);
  }
});

test('alpha.17 generated bytes still replay and can evolve without replacing the embedded runtime', t => {
  const cwd = workspace(t), dir = join(cwd,'tracker'), file = join(cwd,'models.json');
  const events = [models.models[0], {...models.models[1], admin:{role:'staff'}}];
  writeFileSync(file,JSON.stringify({models:events}));
  assert.equal(cli(cwd,'models','tracker',file,'--admin').status,0);
  for (const [path,source] of renderModelHistory('tracker',events,2,3)) writeFileSync(join(dir,path),source);
  writeFileSync(join(dir,'.hum-models.json'),JSON.stringify({version:3,name:'tracker',admin:true,events},null,2)+'\n');
  // Fingerprints from the released alpha.17 renderer, not from the renderer under test.
  for (const [path,hash] of Object.entries({
    'app/src/main.rt':'1ffee5158ae996fee5f34a0f4428a88fdbfc339aedb04412318072839a9f4b55',
    'app/src/model_tasks.rt':'360625f29a42e0e7b551b31003a6643246360b8d08791fa876ac5c1dae8c28ce',
    'app/src/model_projects.rt':'e09e5d9b389fc7da9d29b18f4691487779a91f19d862dd8b99f4f2d92867c431',
    'tests/models.test.mjs':'3ef050e712c27f83db0af0a974fde6c8bfc9e36a3da50c262af713be6e61ae7d',
    '.hum-models.json':'ea2c6f0573824a585d596d31b0a0d69cb551ea99d48c008bf5cb7a7fb9377c33',
  })) assert.equal(createHash('sha256').update(readFileSync(join(dir,path))).digest('hex'),hash,path);
  const update = () => cli(cwd,'models','tracker',file,'--update','--apply');
  assert.match(update().stdout,/No model changes/);
  writeFileSync(file,JSON.stringify({models:[...events,{name:'notes',fields:['body:text']}]}));
  const evolved = update();
  assert.equal(evolved.status,0,evolved.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir,'.hum-models.json'))).version,3);
  assert.match(update().stdout,/No model changes/);
});

test('model evolution refuses modified, colliding, linked and interrupted project files', t => {
  const {cwd, dir, save, generate} = evolution(t);
  save({models:[...models.models,{name:'notes', fields:['body:text']}]});
  const reject = () => {
    const before = filesIn(dir), result = generate('--update', '--apply');
    assert.notEqual(result.status, 0);
    assert.deepEqual(filesIn(dir), before);
  };
  const state = join(dir, '.hum-models.json'), saved = readFileSync(state);
  for (const malformed of ['{', ' '.repeat(131073), '{"name":"tracker","version":1,"events":[{"name":"../escape","fields":["a:text"]}]}']) {
    writeFileSync(state, malformed); reject();
  }
  writeFileSync(state, saved);
  mkdirSync(join(dir, '.hum-models-update')); reject(); rmSync(join(dir,'.hum-models-update'), {recursive:true});
  const stray = join(dir,'app/src/migrations/008-unrecorded.sql');
  writeFileSync(stray, 'SELECT 1'); reject(); rmSync(stray);
  for (const path of ['app/src/main.rt','tests/models.test.mjs','app/src/migrations/001-create-resource-projects.sql']) {
    const file = join(dir,path), original = readFileSync(file);
    writeFileSync(file, 'custom\n'); reject(); writeFileSync(file, original);
  }
  const collision = join(dir, 'app/src/model_notes.rt');
  writeFileSync(collision, 'custom\n'); reject(); rmSync(collision);
  symlinkSync(join(cwd, 'outside'), collision); reject(); rmSync(collision);
  assert.equal(existsSync(join(cwd, 'outside')), false);
  const file = join(dir, 'tests/models.test.mjs'), content = readFileSync(file);
  rmSync(file); rmSync(join(dir,'tests'), {recursive:true});
  mkdirSync(join(cwd,'external-tests')); writeFileSync(join(cwd,'external-tests/models.test.mjs'), content);
  symlinkSync(join(cwd,'external-tests'), join(dir,'tests')); reject();
  assert.deepEqual(readFileSync(join(cwd,'external-tests/models.test.mjs')), content);
});

test('model evolution rolls back an earlier migration and generated module after a late write failure', {skip:process.getuid?.() === 0}, t => {
  const {dir, save, generate} = evolution(t), before = filesIn(dir);
  save({models:[...models.models,{name:'notes', fields:['project_id:ref:projects']}]});
  const tests = join(dir, 'tests'), mode = lstatSync(tests).mode & 0o777;
  chmodSync(tests, 0o555);
  try {
    const result = generate('--update','--apply');
    assert.notEqual(result.status, 0);
    assert.deepEqual(filesIn(dir), before);
    assert.equal(existsSync(join(dir,'.hum-models-update')), false);
  } finally { chmodSync(tests, mode); }
  const again = generate('--update','--apply');
  assert.equal(again.status, 0, again.stderr);
});

test('deleting a current manifest cannot downgrade a generated service to legacy templates', t => {
  const {dir, cwd, generate, save} = evolution(t), manifest = join(dir, '.hum-models.json');
  rmSync(manifest);
  const old = join(cwd, 'previous.json');
  writeFileSync(old, JSON.stringify(models));
  save({models:[...models.models,{name:'notes',fields:['body:text']}]});
  assert.notEqual(generate('--update','--apply').status, 0);
  assert.notEqual(generate('--update','--apply','--previous','schema.json').status, 0);
  const before = filesIn(dir);
  for (const flags of [[], ['--apply']]) {
    const plan = generate('--update','--previous',old,...flags);
    assert.notEqual(plan.status, 0);
    assert.match(plan.stderr, /modified generated file/);
    assert.deepEqual(filesIn(dir), before);
  }
});

test('the installed CLI creates an independent service with HTTP tests and a constrained schema', t => {
  const cwd = workspace(t);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const archive = join(cwd, 'cli.tar.gz');
  execFileSync('tar', ['-czf', archive, '--', ...cliFiles], {cwd:root, env:{...process.env, COPYFILE_DISABLE:'1'}});
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const prefix = join(cwd, 'local tools');
  execFileSync('python3', [join(root, 'install-hum.py'), '--prefix', prefix, '--archive', archive, '--sha256', digest],
    {cwd, env:{...process.env, HOME:cwd}});
  execFileSync(join(prefix, 'bin/hum'), ['generate', ...tickets, '--ci'], {cwd});
  writeFileSync(join(cwd, 'schema.json'), JSON.stringify(models));
  execFileSync(join(prefix, 'bin/hum'), ['generate', 'models', 'tracker', 'schema.json'], {cwd});
  writeFileSync(join(cwd, 'schema.json'), JSON.stringify({models:[...models.models,{name:'notes', fields:['task_id:ref:tasks']}]}));
  execFileSync(join(prefix, 'bin/hum'), ['generate', 'models', 'tracker', 'schema.json', '--update', '--apply'], {cwd});
  rmSync(prefix, {recursive:true});
  const dir = join(cwd, 'tickets');
  accessSync(join(dir, 'hum'), constants.X_OK);
  assert.deepEqual(readdirSync(join(dir, 'tests')), ['resource.test.mjs']);
  assert.ok(lstatSync(join(dir, '.github/workflows/hum.yml')).isFile());
  // Editing the hosted reference must update the native build input even after uninstall.
  writeFileSync(join(dir, 'app/app.css'), 'body { color: navy; }');
  assert.equal(readFileSync(join(dir, 'app/src/app.css'), 'utf8'), 'body { color: navy; }');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(join(dir, 'app/src/schema.sql'), 'utf8'));
  const insert = db.prepare('INSERT INTO resource_tickets (id, revision, field_title, field_priority, field_active) VALUES (?, ?, ?, ?, ?)');
  insert.run(1, 1, "Editor's copy", -3, 0);
  assert.deepEqual({...db.prepare('SELECT field_title, field_priority, field_active FROM resource_tickets WHERE id = 1').get()},
    {field_title:"Editor's copy", field_priority:-3, field_active:0});
  for (const args of [[1, 1, 'duplicate', 0, 0], [2, 0, 'no revision', 1, 1], [2, 1.5, 'fractional revision', 1, 1],
    [2, 1, 'not boolean', 1, 2], [2, 1, 'fractional priority', 0.5, 1],
    [2, 1, '', 1, 1], [2, 1, null, 1, 1], [2, 1, Buffer.from('a'), 1, 1], [2, 1, 'out of range', 2147483648, 1]]) {
    assert.throws(() => insert.run(...args), /constraint/i);
  }
  assert.equal(db.prepare('SELECT count(*) AS rows FROM resource_tickets').get().rows, 1);
  const related = join(cwd, 'tracker');
  assert.deepEqual(readdirSync(join(related, 'tests')), ['models.test.mjs']);
  const migrations = join(related, 'app/src/migrations');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(migrations).sort()) db.exec(readFileSync(join(migrations, file), 'utf8'));
  assert.throws(() => db.exec("INSERT INTO resource_projects VALUES (1,1,X'61')"), /constraint/i);
  db.exec("INSERT INTO resource_projects VALUES (1,1,'Operations')");
  const task = db.prepare('INSERT INTO resource_tasks VALUES (?,1,?,0,?)');
  assert.throws(() => task.run(1, 'Orphan', 2), /foreign key/i);
  task.run(1, 'Triage', 1);
  db.exec('INSERT INTO resource_notes VALUES (1,1,1)');
  assert.throws(() => db.exec('DELETE FROM resource_tasks WHERE id=1'), /foreign key/i);
  assert.throws(() => db.exec('DELETE FROM resource_projects WHERE id=1'), /foreign key/i);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM resource_tasks WHERE field_project_id=1 AND id>1 ORDER BY id LIMIT 20').all();
  assert.ok(plan.some(row => /SEARCH .*INDEX/i.test(row.detail)), JSON.stringify(plan));
  const withoutCI = cli(cwd, 'resource', 'flags', 'enabled:bool');
  assert.equal(withoutCI.status, 0, withoutCI.stderr);
  assert.equal(existsSync(join(cwd, 'flags/.github')), false);
});
