import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliFiles } from '../host/new.mjs';

const generator = fileURLToPath(new URL('../host/generate.mjs', import.meta.url));
const tickets = ['resource', 'tickets', 'title:text', 'priority:integer', 'active:bool'];
function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'hum-resource-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  return cwd;
}
function cli(cwd, ...args) {
  return spawnSync(process.execPath, [generator, ...args], {cwd, encoding:'utf8'});
}

test('preview describes the API and optional workflow without claiming a destination', t => {
  const cwd = workspace(t);
  const preview = cli(cwd, ...tickets, '--dry-run', '--ci');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /POST \/tickets/);
  assert.match(preview.stdout, /tests\/resource\.test\.mjs/);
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
    [2, 1, '', 1, 1], [2, 1, null, 1, 1], [2, 1, 'out of range', 2147483648, 1]]) {
    assert.throws(() => insert.run(...args), /constraint/i);
  }
  assert.equal(db.prepare('SELECT count(*) AS rows FROM resource_tickets').get().rows, 1);
  const withoutCI = cli(cwd, 'resource', 'flags', 'enabled:bool');
  assert.equal(withoutCI.status, 0, withoutCI.stderr);
  assert.equal(existsSync(join(cwd, 'flags/.github')), false);
});
