import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { testClient } from '../host/testing.mjs';
import { openSql } from '../host/sql.mjs';
import { previewWrite, trialResult, workspacePath } from '../host/triage-samples.mjs';

const pkg = existsSync(new URL('../host/new.mjs', import.meta.url)) ? 'examples/triage' : 'app';
const spaces = '/api/workspaces';
async function json(response, status = 200) {
  if (response.status !== status) assert.fail(`Expected HTTP ${status}, received ${response.status}: ${await response.text()}`);
  return response.json();
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-triage-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys'), database = join(dir, 'inbox.sqlite');
  const auth = user => ({headers: {Authorization: 'Bearer ' + execFileSync('./hum', ['key', user, keys], {encoding:'utf8'}).trim()}});
  return {alice: auth('alice'), bob: auth('bob'), kim: auth('kim'), keys, database};
}

test('a report sample must fill exactly the extra captures and cannot choose the team or issue', () => {
  const report = '/api/workspaces/:team/issues/:issue/reports/:month';
  assert.equal(workspacePath(report, 2, 7, {month:'2026-01'}), '/api/workspaces/2/issues/7/reports/2026-01');
  assert.equal(workspacePath('/workspaces/:team/visits by day', 2, 7), '/workspaces/2/visits%20by%20day');
  for (const fields of [undefined, null, {}, {month:'2026-01',team:'1'}, {month:'2026-01',issue:'3'},
    {month:'..'}, {month:'../admin'}, {month:'1?team=1'}, {month:'%2F'}, {month:['1']}, {month:''}]) {
    assert.equal(workspacePath(report, 2, 7, fields), null);
  }
  assert.equal(workspacePath('/workspaces/3/report', 2, 7), null);
  assert.equal(workspacePath('/workspaces/:team/reports/:constructor', 2, 7), null);
});

test('a new write needs an explicit sample, never credentials, a custom URL or a weaker verdict', () => {
  const path = '/api/workspaces/:team/issues/:issue/comments/:note';
  const sample = {params:{note:'4'}, json:{revision:1, body:'Review'}};
  const write = previewWrite(path, 5, 3, sample);
  assert.equal(write.target, '/api/workspaces/5/issues/3/comments/4');
  assert.deepEqual(write.data, {revision:1, body:'Review'});
  assert.equal(previewWrite('/workspaces/:team/close', 5, 3, {form:{reason:'Test & review'}}).data.toString(),
    'reason=Test+%26+review');
  assert.equal(previewWrite('/api/workspaces/:team/clear', 5, 3, {}).data, undefined);
  for (const unsafe of [undefined, [], null, {...sample, params:{note:'4', team:'2'}},
    {...sample, headers:{Cookie:'test'}}, {...sample, url:'https://example.com'}, {...sample, status:404},
    {...sample, form:{}}, {...sample, json:{team_id:8}}, {...sample, json:{issue:4}},
    {...sample, json:{authorization:'test'}}, {...sample, json:[1]}, {...sample, json:{name:{bad:true}}}]) {
    assert.equal(previewWrite(path, 5, 3, unsafe), null);
  }
});

test('a trial rolls back and distinguishes a scoped write from a no-op, a transfer or a cross-team delete', t => {
  const db = openSql(':memory:', [
    {id:'notes',sql:'CREATE TABLE notes(team_id INTEGER, id INTEGER, body TEXT, PRIMARY KEY(team_id,id))'},
    {id:'global',sql:'CREATE TABLE totals(n INTEGER)'},
    {id:'seed',sql:"INSERT INTO notes VALUES (1,7,'A'), (2,7,'B')"},
  ]);
  t.after(() => db.close());
  for (const [sql, expected] of [
    ["UPDATE notes SET body='Done' WHERE team_id=1 AND id=7", 'scoped'],
    ["UPDATE notes SET body='Done' WHERE id=7", 'outside'],
    ['DELETE FROM notes WHERE id=7', 'outside'],
    ['DELETE FROM notes WHERE team_id=2', 'outside'],
    ['DELETE FROM notes WHERE team_id=1 AND id=7', 'scoped'],
    ['UPDATE notes SET team_id=3 WHERE team_id=1', 'outside'],
    ['INSERT INTO totals VALUES (4)', 'outside'],
    ['UPDATE notes SET body=body WHERE id=7', 'unchanged'],
  ]) {
    db.begin(false);
    assert.notEqual(db.request(JSON.stringify(['execute',sql,[]])), 'null');
    assert.equal(trialResult(db, 1), expected, sql);
    db.begin(true);
    assert.deepEqual(JSON.parse(db.request('["query","SELECT body FROM notes ORDER BY team_id",[]]')), [{body:'A'},{body:'B'}]);
    assert.equal(db.request('["query","SELECT n FROM totals",[]]'), '[]');
    db.finish(true);
  }
});

test('the private check reports workspace pages and APIs without treating writes as reads', {timeout:30000}, () => {
  const result = spawnSync(process.execPath, ['host/triage-preview.mjs', pkg, '--check'], {encoding:'utf8', timeout:25000});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  for (const root of ['/workspaces/:team', '/api/workspaces/:team']) {
    for (const path of ['/members', '/admin', '/billing', '/issues/:issue/comments']) {
      assert.ok(report.workspaceReads.includes(root + path), `missing GET ${root + path}`);
    }
    assert.ok(!report.workspaceReads.includes(root + '/remove'));
    for (const path of ['/remove', '/accept', '/billing/settle', '/issues', '/issues/:issue/comments']) {
      assert.ok(report.workspaceWrites.includes('POST ' + root + path), `missing POST ${root + path}`);
    }
  }
  assert.ok(report.checks.includes('accepted member access to workspace reads and writes'));
  assert.ok(report.checks.includes('delegated admin access to workspace reads and writes'));
  assert.ok(report.workspaceWrites.includes('PATCH /api/workspaces/:team/issues/:issue'));
  assert.ok(report.workspaceWrites.includes('POST /workspaces/:team/issues/:issue/edit'));
  assert.doesNotMatch(result.stdout, /http:|password=|hum=|local\.|test-[0-9a-f]{16}/);
});

test('a private preview requires sign-in, ignores configured stores and discards its accounts on stop', {timeout:30000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-preview-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const env = {...process.env, TMPDIR:dir, HUM_DATABASE:join(dir, 'real.sqlite'),
    HUM_ACCOUNTS:join(dir, 'real-accounts.sqlite'), HUM_KEYS:join(dir, 'missing'), HUM_CANDIDATE:'not-a-worker'};
  const child = spawn(process.execPath, ['host/triage-preview.mjs', pkg], {env, stdio:['ignore','pipe','inherit']});
  const exit = once(child, 'exit');
  t.after(async () => { child.kill(); await exit; });
  const output = createInterface({input:child.stdout});
  let url;
  for await (const line of output) {
    if (line.startsWith('http://')) { url = new URL(line); break; }
  }
  assert.ok(url, 'expected a checked local preview');
  assert.equal(url.host, `hum-${url.port}.localhost:${url.port}`);
  const local = `http://127.0.0.1:${url.port}`;
  assert.equal((await fetch(local + spaces)).status, 401);
  const page = await fetch(local, {headers:{Accept:'text/html'}, redirect:'manual'});
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), url.origin + '/_hum/session');
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(readdirSync(dir), []);
});

if (pkg !== 'app') test('a generated project stops rather than using a sample that changes the team', async t => {
  const {createProject} = await import('../host/new.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hum-reads-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const cwd = createProject(join(dir, 'inbox'), 'triage');
  mkdirSync(join(cwd, '.hum/bin/app'), {recursive:true});
  copyFileSync('.hum/bin/examples/triage/triage', join(cwd, '.hum/bin/app/app'));
  const route = '/api/workspaces/:team/issues/:issue/comments';
  writeFileSync(join(cwd, 'app/preview.json'), JSON.stringify({[route]:{team:'private-sample'}}));
  const result = spawnSync(process.execPath, ['host/triage-preview.mjs', 'app', '--check'], {cwd, encoding:'utf8', timeout:15000});
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.route, route);
  assert.doesNotMatch(result.stdout + result.stderr, /private-sample|http:|password=|hum=/);
});

if (pkg !== 'app') test('preview refuses access overrides for built-ins, unknown methods and unregistered routes', async t => {
  const {createProject} = await import('../host/new.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hum-access-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const cwd = createProject(join(dir, 'inbox'), 'triage');
  mkdirSync(join(cwd, '.hum/bin/app'), {recursive:true});
  copyFileSync('.hum/bin/examples/triage/triage', join(cwd, '.hum/bin/app/app'));
  for (const key of ['GET /api/workspaces/:team/billing', 'POST /api/workspaces/:team/grant', 'GET /',
    'HEAD /api/workspaces/:team/admin', 'GET /api/workspaces/:team/missing']) {
    writeFileSync(join(cwd, 'app/preview.json'), JSON.stringify({access:{[key]:'member'}}));
    const result = spawnSync(process.execPath, ['host/triage-preview.mjs', 'app', '--check'], {cwd, encoding:'utf8', timeout:15000});
    assert.equal(result.status, 1, key);
    assert.match(JSON.parse(result.stdout).reason, /access.*new registered route/i);
  }
});

// The usual --no-build suite uses the prebuilt inbox. Opt in to compile one
// editable project with intentional runtime grants, independent of preview.json.
if (pkg !== 'app') test('preview checks custom routes against actual accepted member and delegated admin grants', {
  skip: !process.env.HUM_TEST_TRIAGE_PREVIEW_BUILD,
}, async t => {
  const {createProject} = await import('../host/new.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hum-role-fixture-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const cwd = createProject(join(dir, 'inbox'), 'triage');
  const readRoute = '/api/workspaces/:team/issues/:issue/report/:view', writeRoute = '/api/workspaces/:team/requests';
  const get = `GET ${readRoute}`, post = `POST ${writeRoute}`;
  // The opposite verbs exist too, but are deliberately left owner-only.
  const ownerRead = `GET ${writeRoute}`, ownerWrite = `POST ${readRoute}`;
  const source = join(cwd, 'app/src/main.rt');
  writeFileSync(source, readFileSync(source, 'utf8')
    .replace('    match transport {', `    app.try_read("${readRoute}", |db, req| {
        match req.params().get("view") {
            Some("contacts") => Ok(Response::json(200, Json::Array(roster(db, true)?))),
            Some("notes") => Ok(Response::json(200, Json::Array(db.query("SELECT reference AS summary FROM triage_billing_activity ORDER BY revision", vec![])?))),
            _ => detail(db, req),
        }
    });
    app.try_read("${writeRoute}", queue);
    app.post("${readRoute}", |db, req| submitted(req, new_issue(db, req)));
    app.post("${writeRoute}", |db, req| submitted(req, new_issue(db, req)));
    match transport {`)
    .replace('        _ => Access::Owner,', `        ("GET", "${readRoute}") => Access::Member,
        ("POST", "${writeRoute}") => Access::Manager,
        _ => Access::Owner,`));
  execFileSync('./hum', ['build','app'], {cwd});
  function check(access, ok) {
    const sample = {json:{title:'Shared request',details:'Sample only'}};
    const params = {view:'public'};
    writeFileSync(join(cwd, 'app/preview.json'), JSON.stringify({[readRoute]:params, [post]:sample, [ownerWrite]:{...sample, params}, access}));
    const result = spawnSync(process.execPath, ['host/triage-preview.mjs','app','--check'], {cwd, encoding:'utf8', timeout:30000});
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    return JSON.parse(result.stdout);
  }
  for (const [access, route, stage] of [[{},readRoute,'accepted member'], [{[get]:'member'},writeRoute,'delegated admin'],
    [{[get]:'member',[post]:'member'},writeRoute,'accepted member']]) {
    const report = check(access, false);
    assert.equal(report.route, route);
    assert.ok(report.failed.startsWith(stage));
  }
  assert.match(check({[get]:200}, false).reason, /member or manager/);
  const access = {[get]:'member',[post]:'manager'};
  assert.deepEqual(check(access, true).customRouteAccess, {...access, [ownerRead]:'owner', [ownerWrite]:'owner'});

  // Reuse this exact edited app as a package candidate. Both the grant and
  // preview.json changed, but neither can approve the wider audience.
  const native = join(dir, 'native');
  execFileSync('./hum', ['new', '--triage', native]);
  copyFileSync(join(cwd, 'app/preview.json'), join(native, 'app/preview.json'));
  const review = (approval, status) => {
    const env = {...process.env};
    delete env.HUM_APPROVED_ACCESS;
    if (approval) env.HUM_APPROVED_ACCESS = JSON.stringify(approval);
    const args = ['host/tools.sh', 'check-inbox-package', join(cwd, '.hum/bin/app/app')];
    // A source-only installation can require a cold SQLite image build.
    const run = spawnSync('bash', args, {cwd:native, env, encoding:'utf8', timeout:240000});
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr);
    assert.equal(run.stdout, '');
    return JSON.parse(run.stderr.split('\n').find(line => line.startsWith('{"ok":')));
  };
  const blocked = review(undefined, 1);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.findings[0].code, 'access_expanded');
  assert.deepEqual(blocked.accessChanges, [
    {method:'GET', route:readRoute, approved:'owner', actual:'member', addedRoles:['manager','member']},
    {method:'POST', route:writeRoute, approved:'owner', actual:'manager', addedRoles:['manager']},
  ]);
  const approved = review(access, 0);
  assert.equal(approved.ok, true);
  assert.equal(approved.accessReview, 'within_policy');
  assert.equal(approved.privacyReview, 'sampled');

  // Permissions and executable stay identical. Only the requested report view
  // changes. A real invitation and an aliased admin record must stay private.
  const samples = JSON.parse(readFileSync(join(cwd, 'app/preview.json'), 'utf8'));
  for (const [view, code] of [['contacts','private_email'], ['notes','private_note']]) {
    samples[readRoute].view = view;
    writeFileSync(join(native, 'app/preview.json'), JSON.stringify(samples));
    const leak = review(access, 1);
    assert.equal(leak.ok, false);
    assert.equal(leak.findings[0].code, code);
    assert.equal(leak.actor, 'member');
    assert.equal(leak.method, 'GET');
    assert.equal(leak.route, readRoute);
    assert.equal(leak.privacyReview, undefined);
    assert.doesNotMatch(JSON.stringify(leak), /@example\.invalid|hum-private-/);
  }
});

if (pkg !== 'app') test('an app with login but no workspace contract cannot open a private preview', () => {
  const result = spawnSync(process.execPath, ['host/triage-preview.mjs', 'examples/server'], {encoding:'utf8', timeout:15000});
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /http:|password=|hum=/);
  assert.match(result.stderr, /Preview stopped/);
});

test('an unconfigured inbox reveals no workspace and writes nothing for an anonymous visitor', async t => {
  const app = await testClient(t, {pkg});
  assert.match(await (await app.request('/')).text(), /HUM_ACCOUNTS/);
  assert.equal((await app.request(spaces)).status, 401);
  assert.equal((await app.form('/workspaces', {name:'Ghost'}, {headers:{'X-Hum-User':'alice'}})).status, 401);
  const thread = spaces + '/1/issues/1/comments';
  assert.equal((await app.request(thread)).status, 401);
  assert.equal((await app.json('POST', thread, {body:'Anonymous'})).status, 401);
  assert.equal((await app.form(thread.replace('/api', ''), {body:'Anonymous'})).status, 401);
});

test('one owner can work in two inboxes with identical local IDs without mixing rows', async t => {
  const {alice, bob, keys} = fixture(t);
  const app = await testClient(t, {pkg, keys});
  async function create(name) {
    const {id} = await json(await app.json('POST', spaces, {name}, alice), 201);
    const base = `${spaces}/${id}`;
    await json(await app.json('POST', base + '/invites', {account:'bob'}, alice), 201);
    assert.equal((await app.json('POST', base + '/accept', {}, bob)).status, 204);
    const issue = await json(await app.json('POST', base + '/issues', {title:name, details:'Private'}, alice), 201);
    assert.equal(issue.id, 1);
    const note = await json(await app.json('POST', base + '/issues/1/comments', {body:name}, bob), 201);
    assert.equal(note.id, 1);
    return base;
  }
  const first = await create('North'), second = await create('South');
  const edit = {title:'Updated', details:'One inbox only', revision:1, status:'active', assignee:''};
  assert.equal((await app.json('PATCH', first + '/issues/1', edit, alice)).status, 200);
  const unchanged = await json(await app.request(second + '/issues/1', alice));
  assert.deepEqual([unchanged.issue.title, unchanged.issue.revision], ['South', 1]);
  // An assignment in South must not block the NOT EXISTS check in North.
  assert.equal((await app.json('PATCH', second + '/issues/1', {...edit,title:'South',assignee:'bob'}, alice)).status, 200);
  assert.equal((await app.json('POST', first + '/remove', {account:'bob'}, alice)).status, 204);
  assert.equal((await app.request(first + '/issues', bob)).status, 404);
  for (const [base, actor, title, note, assignee, seats] of [
    [second, bob, 'South', 'South', 'bob', 2], [first, alice, 'Updated', 'North', null, 1],
  ]) {
    const queue = await json(await app.request(base + '/issues', actor));
    assert.deepEqual(queue.issues.map(i => [i.title,i.assignee]), [[title,assignee]]);
    assert.equal(queue.usage.issues_used, 1);
    const detail = await json(await app.request(base + '/issues/1', actor));
    assert.equal(detail.issue.title, title);
    assert.deepEqual(detail.activity.map(e => e.revision), [2,1]);
    const thread = await json(await app.request(base + '/issues/1/comments', actor));
    assert.deepEqual(thread.comments.map(c => c.body), [note]);
    assert.equal((await json(await app.request(base + '/admin', alice))).seats_used, seats);
  }
});

test('invitations, issue revisions and audit history survive restart without crossing workspace boundaries', async t => {
  const {alice, bob, kim, keys, database} = fixture(t);
  let team, other, path, issue;
  const start = t => testClient(t, {pkg, keys, database});
  await t.test('an owner grants access only to the named recipient after acceptance', async t => {
    const app = await start(t);
    const first = await json(await app.json('POST', spaces, {name:'Harbor desk'}, alice), 201);
    const second = await json(await app.json('POST', spaces, {name:'Separate team'}, bob), 201);
    team = `${spaces}/${first.id}`; other = `${spaces}/${second.id}`;
    const create = {title:'Broken <receipt>', details:'Opening the PDF gives a blank page.'};
    assert.equal((await app.json('POST', team + '/issues', {...create, author:'bob'}, alice)).status, 422);
    issue = await json(await app.json('POST', team + '/issues', create, alice), 201);
    path = `${team}/issues/${issue.id}`;
    assert.equal(issue.revision, 1); assert.equal(issue.assignee, null);
    const forged = {headers: {...bob.headers, 'X-Hum-User':'alice', 'X-Hum-Roles':'owner'}};
    for (const endpoint of [team + '/members', team + '/issues', path, path.replace('/api', '')]) {
      const res = await app.request(endpoint, forged);
      assert.equal(res.status, 404); assert.doesNotMatch(await res.text(), /Broken|Harbor/);
    }
    assert.deepEqual((await json(await app.request(spaces, bob))).workspaces.map(w => w.name), ['Separate team']);
    assert.equal((await app.json('POST', team + '/invites', {account:'bob'}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/invites', {account:'bob'}, alice)).status, 409);
    assert.equal((await app.json('POST', team + '/accept', {}, kim)).status, 404);
    assert.equal((await app.request(path, bob)).status, 404);
    assert.equal((await app.json('POST', team + '/accept', {role:'owner'}, bob)).status, 422);
    assert.equal((await app.json('POST', team + '/accept', {}, bob)).status, 204);
    const hiddenIssue = await json(await app.json('POST', other + '/issues', {title:'Other inbox',details:'Private to Bob.'}, bob), 201);
    assert.equal(hiddenIssue.id, issue.id, 'issue numbers are local to the workspace');
    assert.equal((await app.request(other + '/issues/' + hiddenIssue.id, alice)).status, 404);
    assert.equal((await app.json('POST', team + '/invites', {account:'kim'}, bob)).status, 403);
    assert.equal((await app.json('POST', team + '/invites', {account:'kim'}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/cancel', {account:'kim'}, alice)).status, 204);
    assert.equal((await app.json('POST', team + '/accept', {}, kim)).status, 404);
    assert.equal((await app.json('POST', team + '/invites', {account:'kim'}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/accept', {}, kim)).status, 204);
    assert.equal((await app.request(path, kim)).status, 200);
    assert.equal((await app.json('POST', team + '/remove', {account:'kim'}, alice)).status, 204);
    assert.equal((await app.request(path, kim)).status, 404);
    for (const actor of [bob, kim]) {
      assert.equal((await app.request(team + '/admin', actor)).status, actor === bob ? 403 : 404);
    }
    const roster = await json(await app.request(team + '/members', alice));
    assert.deepEqual(roster.members.map(r => [r.account, r.role]), [['alice','owner'],['bob','member']]);
  });
  await t.test('mutations check the workspace, member assignment and the revision behind each form', async t => {
    const app = await start(t);
    const edit = {title:'Fix receipt', details:'The export is missing a font.', status:'active', assignee:'bob', revision:1};
    assert.equal((await app.json('PATCH', path, edit, kim)).status, 404);
    assert.equal((await app.json('PATCH', path, {...edit, assignee:'kim'}, alice)).status, 422);
    const result = await Promise.all(['First edit','Second edit'].map(title => app.json('PATCH', path, {...edit,title}, bob)));
    assert.deepEqual(result.map(r => r.status).sort(), [200,409]);
    const updated = await json(result.find(r => r.status === 200));
    assert.equal(updated.assignee, 'bob'); assert.equal(updated.revision, 2);
    const losing = await app.form(path.replace('/api', '') + '/edit', {...edit, title:'Late <copy>'}, alice);
    assert.equal(losing.status, 409); assert.match(await losing.text(), /Late &lt;copy&gt;/);
    const snapshot = await json(await app.request(path, alice));
    assert.deepEqual(snapshot.issue, updated);
    assert.deepEqual(snapshot.activity.map(r => [r.revision,r.actor,r.status,r.assignee]), [[2,'bob','active','bob'],[1,'alice','open',null]]);
    const filter = '?status=active&scope=mine';
    assert.deepEqual((await json(await app.request(`${team}/issues${filter}`, bob))).issues.map(r => r.title), [updated.title]);
    assert.deepEqual((await json(await app.request(`${team}/issues${filter}`, alice))).issues, []);
    assert.deepEqual((await json(await app.request(other + '/issues', bob))).issues.map(r => r.title), ['Other inbox']);
    assert.equal((await app.json('POST', team + '/remove', {account:'bob'}, alice)).status, 409);
    assert.equal((await app.json('POST', team + '/remove', {account:'alice'}, bob)).status, 403);
    assert.equal((await app.request(`${team}/issues?status=active&status=open`, bob)).status, 400);
    assert.equal((await app.request(`${team}/issues?before=01`, bob)).status, 400);
    assert.deepEqual((await json(await app.request(path + '?before=2', bob))).activity.map(r => r.revision), [1]);
    const done = await json(await app.json('PATCH', path, {...edit, revision:2, status:'closed'}, bob));
    assert.equal(done.revision, 3);
  });
  // Force a real late failure after the issue UPDATE, at its audit INSERT.
  const offline = new DatabaseSync(database);
  try { offline.exec("CREATE TRIGGER audit_block BEFORE INSERT ON triage_activity BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END"); }
  finally { offline.close(); }
  await t.test('audit failure rolls the entire revision back', async t => {
    const app = await start(t);
    const edit = {title:'Must roll back', details:'Not committed.', assignee:'', status:'open', revision:3};
    assert.equal((await app.json('PATCH', path, edit, alice)).status, 500);
    const {issue: current, activity} = await json(await app.request(path, alice));
    assert.equal(current.title, 'Fix receipt'); assert.equal(current.status, 'closed'); assert.equal(current.revision, 3);
    assert.deepEqual(activity.map(r => r.revision), [3,2,1]);
  });
});

test('discussion is append-only, attributed to accepted members and paged within one issue', async t => {
  const {alice, bob, kim, keys, database} = fixture(t);
  const start = t => testClient(t, {pkg, keys, database});
  let team, thread, after;
  await t.test('membership gates both transports and each issue has a separate thread', async t => {
    const app = await start(t);
    const create = async (name, who) => `${spaces}/${(await json(await app.json('POST', spaces, {name}, who), 201)).id}`;
    const report = async (workspace, who, title) => {
      const row = await json(await app.json('POST', workspace + '/issues', {title, details:'Investigating.'}, who), 201);
      return `${workspace}/issues/${row.id}/comments`;
    };
    team = await create('Receiving', alice);
    thread = await report(team, alice, 'First shipment');
    const sibling = await report(team, alice, 'Second shipment');
    const foreign = await report(await create('Shipping', kim), kim, 'Private shipment');
    assert.equal((await app.json('POST', foreign, {body:'Other workspace note'}, kim)).status, 201);
    assert.equal((await app.json('POST', sibling, {body:'Other issue note'}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/invites', {account:'bob'}, alice)).status, 201);
    const forged = {headers:{...kim.headers, 'X-Hum-User':'alice', 'X-Hum-Roles':'owner'}};
    for (const visitor of [bob, forged]) {
      assert.equal((await app.request(thread, visitor)).status, 404);
      assert.equal((await app.json('POST', thread, {body:'Not a member'}, visitor)).status, 404);
      assert.equal((await app.form(thread.replace('/api', ''), {body:'Not a member'}, visitor)).status, 404);
    }
    assert.equal((await app.json('POST', team + '/accept', {}, bob)).status, 204);
    assert.deepEqual(await json(await app.request(thread, bob)), {comments:[], next_before:null});
    assert.equal((await app.json('POST', foreign, {body:'Wrong tenant'}, bob)).status, 404);
    const missing = team + '/issues/99/comments';
    assert.equal((await app.request(missing, bob)).status, 404);
    assert.equal((await app.json('POST', missing, {body:'No issue'}, bob)).status, 404);
    const htmlThread = thread.replace('/api','');
    for (const fields of [{form_account:'alice', body:'Alice draft'}, {body:'Unbound draft'}, {form_account:'alice', body:'Alice draft', review:'1'}]) {
      const stale = await app.form(htmlThread, fields, bob);
      assert.equal(stale.status, 409);
      assert.doesNotMatch(await stale.text(), /Alice draft|Unbound draft|Post comment/);
    }
    for (const input of [{body:'  '}, {body:'x'.repeat(501)}, {body:'x\u0001y'}, {body:'note', author:'alice'}, {body:'note', team_id:2}, {body:'note', form_account:'bob'}, {body:'note', review:'1'}]) {
      assert.equal((await app.json('POST', thread, input, bob)).status, 422);
    }
    const first = await json(await app.json('POST', thread, {body:' <em>Label</em> & seal\r\nNext line. '}, bob), 201);
    assert.deepEqual([first.id, first.author, first.body], [1, 'bob', '<em>Label</em> & seal\nNext line.']);
    assert.ok(first.recorded);
    const limit = '\u{10400}'.repeat(498) + '\nA';
    const boundary = await json(await app.json('POST', thread, {body:limit.replace('\n','\r\n')}, bob), 201);
    assert.equal(boundary.body, limit);
    for (let n = 3; n <= 13; n++) assert.equal((await app.json('POST', thread, {body:'Note ' + n}, alice)).status, 201);
    const latest = await json(await app.request(thread, bob));
    assert.deepEqual(latest.comments.map(c => c.id), [13,12,11,10,9,8,7,6,5,4,3,2]);
    after = latest.next_before;
    const htmlPath = thread.replace('/api','');
    const page = await (await app.request(htmlPath, bob)).text();
    assert.ok(page.includes(`href="${htmlPath}?before=${after}#comments"`));
    assert.equal((await app.json('POST', team + '/billing/subscription', {revision:1, plan:'starter', status:'canceled'}, alice)).status, 204);
    // Pausing intake doesn't close discussions. A later append must not move
    // the older page or invalidate the issue editor.
    assert.equal((await app.json('POST', thread, {body:'Just in'}, bob)).status, 201);
    const detail = await json(await app.request(thread.slice(0, -'/comments'.length), alice));
    assert.deepEqual([detail.issue.revision, detail.activity.length], [1,1]);
    for (const suffix of ['?before=0','?before=2&before=3','?issue=2']) assert.equal((await app.request(thread + suffix, bob)).status, 400);
    assert.deepEqual((await json(await app.request(foreign, kim))).comments.map(c => c.body), ['Other workspace note']);
    assert.equal((await app.json('POST', team + '/remove', {account:'bob'}, alice)).status, 204);
  });
  await t.test('a removed member loses access without erasing earlier comments', async t => {
    const app = await start(t);
    assert.equal((await app.request(thread, bob)).status, 404);
    assert.equal((await app.form(thread.replace('/api', ''), {body:'Stale form'}, bob)).status, 404);
    const older = await json(await app.request(thread + '?before=' + after, alice));
    assert.equal(older.next_before, null);
    assert.deepEqual(older.comments.map(c => [c.id, c.author, c.body]), [[1, 'bob', '<em>Label</em> & seal\nNext line.']]);
    const html = await (await app.request(thread.replace('/api', '') + '?before=' + after, alice)).text();
    assert.match(html, /&lt;em&gt;Label&lt;\/em&gt; &amp; seal/);
    assert.doesNotMatch(html, /<em>Label<\/em>/);
    assert.ok(html.includes(`href="${thread.replace('/api','')}#comments"`));
    assert.equal((await json(await app.request(thread, alice))).comments[0].body, 'Just in');
  });
});

test('delegated access is local, revocable and recorded with the authenticated actor', async t => {
  const {alice, bob, kim, keys, database} = fixture(t);
  let team;
  await t.test('only the owner delegates and admins cannot change their peers or owner', async t => {
    const app = await testClient(t, {pkg, keys, database});
    const create = async name => `${spaces}/${(await json(await app.json('POST', spaces, {name}, alice), 201)).id}`;
    team = await create('Dispatch');
    const other = await create('Returns');
    const post = (action, account, actor) => app.json('POST', team + '/' + action, {account}, actor);
    for (const [who, actor] of [['bob',bob], ['kim',kim]]) {
      assert.equal((await post('invites', who, alice)).status, 201);
      assert.equal((await post('grant', who, alice)).status, 409);
      assert.equal((await app.request(team + '/admin', actor)).status, 404);
      assert.equal((await app.json('POST', team + '/accept', {}, actor)).status, 204);
    }
    assert.equal((await post('grant', 'bob', bob)).status, 403);
    assert.equal((await post('grant', 'bob', alice)).status, 204);
    // HEAD borrows the GET route. A billing read grant must not grant a
    // billing write, even with forged authority or invalid handler input.
    for (const root of [team, team.slice(4)]) {
      for (const [who, status] of [[alice,200],[bob,200],[kim,403]]) {
        assert.equal((await app.request(root + '/billing', {...who, method:'HEAD'})).status, status);
        assert.equal((await app.request(root + '/members', {...who, method:'HEAD'})).status, 200);
      }
      const forged = {headers:{...bob.headers, 'X-Hum-User':'alice', 'X-Hum-Roles':'owner'}};
      const change = root + '/billing/subscription?role=owner';
      const denied = root === team ? await app.json('POST', change, {}, forged) : await app.form(change, {}, forged);
      assert.equal(denied.status, 403);
    }
    for (const action of ['grant','revoke','remove']) assert.equal((await post(action, 'alice', alice)).status, 409);
    assert.equal((await post('grant', 'kim', bob)).status, 403);
    assert.equal((await post('revoke', 'bob', bob)).status, 403);
    assert.equal((await post('grant', 'kim', alice)).status, 204);
    assert.equal((await post('remove', 'kim', bob)).status, 409);
    assert.equal((await post('remove', 'alice', bob)).status, 409);
    assert.equal((await post('revoke', 'kim', alice)).status, 204);
    assert.equal((await post('invites', 'pending', bob)).status, 201);
    assert.equal((await app.json('POST', other + '/invites', {account:'bob'}, alice)).status, 201);
    assert.equal((await app.json('POST', other + '/accept', {}, bob)).status, 204);
    assert.deepEqual((await json(await app.request(spaces, bob))).workspaces.map(w => [w.name,w.role]), [['Returns','member'],['Dispatch','admin']]);
    assert.equal((await app.json('POST', other + '/invites', {account:'pending'}, bob)).status, 403);
    assert.equal((await app.request(other + '/admin', bob)).status, 403);
    assert.equal((await post('invites', 'temporary', bob)).status, 201);
    assert.equal((await post('cancel', 'temporary', bob)).status, 204);
    assert.equal((await app.request(team + '/admin', kim)).status, 403);
    assert.ok(!(await json(await app.request(team + '/members', kim))).members.some(m => m.account === 'pending'));
    assert.equal((await post('remove', 'kim', bob)).status, 204);
    assert.equal((await post('revoke', 'bob', alice)).status, 204);
    assert.equal((await app.request(team + '/billing', {...bob, method:'HEAD'})).status, 403);
    assert.equal((await app.request(team + '/billing', {...kim, method:'HEAD'})).status, 404);
    const denied = await app.form(team.slice(4) + '/cancel', {account:'pending'}, bob);
    assert.equal(denied.status, 403);
    assert.equal((await app.request(team + '/admin', bob)).status, 403);
    assert.equal((await app.request(team + '/issues', bob)).status, 200);
    assert.equal((await app.request(team + '/issues', kim)).status, 404);
  });
  const db = new DatabaseSync(database);
  try { db.exec("CREATE TRIGGER block_team_log BEFORE INSERT ON triage_admin_activity BEGIN SELECT RAISE(ABORT,'activity unavailable'); END"); }
  finally { db.close(); }
  await t.test('a failed history write rolls back membership, quota and delegation after restart', async t => {
    const app = await testClient(t, {pkg, keys, database});
    const dashboard = async () => json(await app.request(team + '/admin', alice));
    const before = await dashboard();
    assert.equal(before.seats_used, 3);
    assert.deepEqual(before.activity.slice(0,4).map(e => [e.actor,e.event,e.subject]), [
      ['alice','Admin access revoked','bob'], ['bob','Member removed','kim'], ['bob','Invitation canceled','temporary'], ['bob','Invitation sent','temporary'],
    ]);
    for (const [action,account] of [['invites','new'], ['cancel','pending'], ['grant','bob'], ['remove','bob']]) {
      assert.equal((await app.json('POST', team + '/' + action, {account}, alice)).status, 500);
    }
    assert.deepEqual(await dashboard(), before);
    assert.equal((await app.request(team + '/admin', bob)).status, 403);
  });
});

test('an API draft round-trips through a browser form without a spurious revision', async t => {
  const {alice, keys} = fixture(t);
  const app = await testClient(t, {pkg, keys});
  const {id} = await json(await app.json('POST', spaces, {name:'Printing'}, alice), 201);
  const issues = `${spaces}/${id}/issues`, title = 'Print log', details = 'A\n' + 'x'.repeat(1598);
  const create = text => app.json('POST', issues, {title, details:text}, alice);
  for (const text of ['log\x1b[0m', 'invalid\u0080text', details + 'x']) assert.equal((await create(text)).status, 422);
  const issue = await json(await create(details), 201);
  const path = `${issues}/${issue.id}`;
  const saved = await app.form(path.slice(4) + '/edit', {revision:1, title, details:details.replace('\n','\r\n'), status:'open', assignee:''}, alice);
  assert.equal(saved.status, 303);
  const snapshot = await json(await app.request(path, alice));
  assert.deepEqual(snapshot.issue, issue);
  assert.deepEqual(snapshot.activity.map(row => row.revision), [1]);
  assert.equal((await json(await create('A\rB\r\nC\t1'), 201)).details, 'A\nB\nC\t1');
});

test('same-name members remain distinguishable when assigning work and removing access', async t => {
  const {alice, keys} = fixture(t);
  const accounts = ['a','b'].map(id => 'local.' + id.repeat(32) + '.reader');
  const members = accounts.map(account => ({headers:{Authorization:'Bearer ' + execFileSync('./hum', ['key', account, keys], {encoding:'utf8'}).trim()}}));
  const app = await testClient(t, {pkg, keys});
  const {id} = await json(await app.json('POST', spaces, {name:'Returns'}, alice), 201);
  const team = spaces + '/' + id;
  for (const [i,account] of accounts.entries()) {
    assert.equal((await app.json('POST', team + '/invites', {account}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/accept', {}, members[i])).status, 204);
  }
  const issue = await json(await app.json('POST', team + '/issues', {title:'Refund',details:'Missing item'}, alice), 201);
  for (const path of ['/members', '/issues/' + issue.id]) {
    const html = await (await app.request(team.slice(4) + path, alice)).text();
    const visible = html.replace(/<[^>]*>/g, '');
    for (const account of accounts) assert.ok(visible.includes(account));
  }
});

test('shared inbox searches keep literal titles, membership and keyset boundaries across pages', async t => {
  const {alice, bob, keys} = fixture(t);
  const app = await testClient(t, {pkg, keys});
  const {id} = await json(await app.json('POST', spaces, {name:'Support'}, alice), 201);
  const team = `${spaces}/${id}`, issues = team + '/issues', inbox = `/workspaces/${id}`;
  const term = 'receipt 50%!_ +&/café#', q = '?' + new URLSearchParams({q:term, scope:'unassigned', status:'open'});
  const other = await json(await app.json('POST', spaces, {name:'Private'}, alice), 201);
  await json(await app.json('POST', `${spaces}/${other.id}/issues`, {title:term, details:'Private intake.'}, alice), 201);
  for (let n = 1; n <= 17; n++) {
    const prefix = n === 15 ? 'receipt 500!_ +&/café#' : n === 16 ? 'receipt 50%!z +&/café#' : 'Receipt 50%!_ +&/café#';
    const draft = {title:`${prefix} ${n}`, details:'A real intake note.'};
    const created = await json(await app.json('POST', issues, draft, alice), 201);
    if (n === 7 || n === 17) await json(await app.json('PATCH', `${issues}/${created.id}`, {...draft,
      status:n === 7 ? 'closed' : 'open', assignee:n === 7 ? '' : 'alice', revision:1}, alice));
  }
  const first = await json(await app.request(issues + q, alice));
  assert.deepEqual(first.issues.map(r => r.id), [14,13,12,11,10,9,8,6,5,4,3,2]);
  assert.equal(first.next_before, 2);
  const link = (html, label) => {
    const match = html.match(new RegExp(`href="([^"]+)"[^>]*>${label}</a>`));
    assert.ok(match, `Missing ${label} link`);
    return new URL(match[1].replaceAll('&amp;', '&'), app.origin);
  };
  const html = await (await app.request(inbox + q, alice)).text();
  const older = link(html, 'Older issues');
  assert.equal(older.pathname, inbox);
  assert.deepEqual(Object.fromEntries(older.searchParams), {q:term, scope:'unassigned', status:'open', before:'2'});
  const last = await json(await app.request(issues + older.search, alice));
  assert.deepEqual(last.issues.map(r => r.id), [1]); assert.equal(last.next_before, null);
  const lastHtml = await (await app.request(inbox + older.search, alice)).text();
  assert.deepEqual(Object.fromEntries(link(lastHtml, 'Latest matching issues').searchParams), {q:term, scope:'unassigned', status:'open'});
  const reset = link(lastHtml, 'Reset inbox filters');
  assert.equal(reset.pathname + reset.search, inbox);
  assert.deepEqual((await json(await app.request(issues + '?q=intake', alice))).issues, [], 'search does not include details');
  const scalar = '\u{10400}';
  assert.equal((await app.request(issues + '?q=' + encodeURIComponent(scalar.repeat(80)), alice)).status, 200);
  for (const query of ['q=x&q=y', 'q=' + encodeURIComponent(scalar.repeat(81)), 'before=1&before=2', 'before=2147483648', 'scope=other', 'extra=1']) {
    assert.equal((await app.request(issues + '?' + query, alice)).status, 400);
  }
  const invalid = await app.request(inbox + '?q=x&q=y', alice);
  assert.equal(invalid.status, 400);
  const notice = await invalid.text();
  assert.match(notice, /one title search/i);
  assert.equal(link(notice, 'Open workspace').pathname, inbox);
  assert.equal((await app.json('POST', team + '/invites', {account:'bob'}, alice)).status, 201);
  for (const endpoint of [inbox, issues]) assert.equal((await app.request(endpoint + '?q=x&q=y', bob)).status, 404);
});

test('duplicate invitations do not consume seats', async t => {
  const {alice, keys} = fixture(t);
  const app = await testClient(t, {pkg, keys});
  const {id} = await json(await app.json('POST', spaces, {name:'Support'}, alice), 201);
  const team = `${spaces}/${id}`;
  for (let n = 1; n <= 23; n++) {
    assert.equal((await app.json('POST', team + '/invites', {account:`reader-${n}`}, alice)).status, 201);
    if (n === 1) assert.equal((await app.json('POST', team + '/invites', {account:'reader-1'}, alice)).status, 409);
  }
  assert.equal((await app.json('POST', team + '/invites', {account:'replacement'}, alice)).status, 409);
  assert.equal((await app.json('POST', team + '/cancel', {account:'reader-1'}, alice)).status, 204);
  assert.equal((await app.json('POST', team + '/invites', {account:'replacement'}, alice)).status, 201);
  const latest = await json(await app.request(team + '/admin', alice));
  assert.equal(latest.seats_used, 24);
  let page = latest;
  const events = [...page.activity];
  while (page.next_before !== null) {
    assert.equal(page.next_before, page.activity.at(-1).revision);
    page = await json(await app.request(`${team}/admin?before=${page.next_before}`, alice));
    assert.ok(page.activity.length > 0 && page.activity[0].revision < events.at(-1).revision);
    events.push(...page.activity);
  }
  assert.deepEqual(events.map(e => [e.event,e.subject]), [
    ['Invitation sent','replacement'], ['Invitation canceled','reader-1'],
    ...Array.from({length:23}, (_,i) => ['Invitation sent',`reader-${23-i}`]), ['Workspace created','alice'],
  ]);
});

test('billing is tenant-local, revisioned and replay-safe after restart', async t => {
  const {alice,bob,kim,keys,database} = fixture(t);
  let team, other;
  await t.test('only owners record real external events; delegated admins may inspect them', async t => {
    const app = await testClient(t, {pkg,keys,database});
    const create = async (name,actor) => `${spaces}/${(await json(await app.json('POST', spaces, {name}, actor), 201)).id}`;
    team = await create('Books',alice); other = await create('Unrelated',kim);
    const post = (path, fields, actor=alice) => app.json('POST',team+path,fields,actor);
    const auth = {reference:'external-1',revision:1,cents:500};
    assert.equal((await post('/invites',{account:'bob'})).status,201);
    assert.equal((await post('/accept',{},bob)).status,204);
    assert.equal((await app.request(team+'/billing',bob)).status,403);
    const activate = {revision:1,payment:'external-1',reference:'team-capture'};
    assert.equal((await post('/billing/activate',activate,bob)).status,403);
    assert.equal((await post('/billing/activate',activate,kim)).status,404);
    for (const [actor,link] of [[kim,'Open workspaces'],[alice,'Open workspace billing']]) {
      const failure = await app.form(team.slice(4)+'/billing/activate', {...activate,revision:'1'}, actor);
      assert.equal(failure.status,404);
      assert.ok((await failure.text()).includes(`>${link}</a>`));
    }
    assert.equal((await app.request(team+'/billing',kim)).status,404);
    assert.equal((await post('/billing/authorize',auth,kim)).status,404);
    assert.equal((await post('/grant',{account:'bob'})).status,204);
    assert.equal((await app.request(team+'/billing',bob)).status,200);
    for (const path of ['/billing/authorize','/billing/settle','/billing/subscription','/billing/activate']) assert.equal((await post(path,auth,bob)).status,403);
    assert.equal((await post('/billing/authorize',{...auth,cents:0})).status,422);
    const invalid = await app.form(team.slice(4)+'/billing/authorize',{revision:'1',reference:'embedded space',cents:'10'},alice);
    assert.equal(invalid.status,422); assert.match(await invalid.text(), /external reference/i);
    const missing = {revision:1,kind:'refund',payment:'foreign-ref',reference:'refund',cents:100};
    assert.equal((await app.json('POST',other+'/billing/authorize',{...auth,reference:'foreign-ref'},kim)).status,204);
    assert.equal((await post('/billing/settle',missing)).status,404);
    assert.equal((await post('/billing/activate',{...activate,payment:'foreign-ref'})).status,404);
    assert.equal((await post('/billing/authorize',auth)).status,204);
    assert.equal((await post('/billing/authorize',{...auth,revision:2})).status,409);
    // Identifiers belong to the recording workspace, not a global lookup.
    assert.equal((await app.json('POST',other+'/billing/authorize',{...auth,revision:2,cents:900},kim)).status,204);
    const settle = (revision,kind,cents,reference) => post('/billing/settle',{payment:'external-1',revision,kind,cents,reference});
    assert.equal((await settle(2,'refund',1,'too-early')).status,409);
    assert.equal((await settle(2,'capture',501,'too-large')).status,409);
    assert.equal((await settle(2,'capture',400,'capt-1')).status,204);
    assert.equal((await settle(2,'capture',100,'late')).status,409);
    assert.equal((await settle(3,'capture',100,'capt-1')).status,409);
    assert.equal((await settle(3,'refund',401,'too-large')).status,409);
    assert.equal((await settle(3,'refund',250,'refund-1')).status,204);
    assert.equal((await settle(4,'capture',101,'reuse-refund')).status,409);
    assert.equal((await post('/revoke',{account:'bob'})).status,204);
    assert.equal((await app.request(team+'/billing?payment=external-1',bob)).status,403);
  });
  await t.test('ledger keeps the signed actor and exact lifetime balances; competing refunds do not both apply', async t => {
    const app = await testClient(t, {pkg,keys,database});
    const write = reference => app.json('POST',team+'/billing/settle',{payment:'external-1',revision:4,kind:'refund',cents:150,reference},alice);
    const results = await Promise.all(['last-a','last-b'].map(write));
    assert.deepEqual(results.map(r => r.status).sort(), [204,409]);
    const snapshot = await json(await app.request(team+'/billing?payment=external-1',alice));
    assert.deepEqual(snapshot.activity.map(r => [r.actor,r.event,r.cents,r.authorized,r.captured,r.refunded]), [
      ['alice','Payment refunded',150,500,400,400], ['alice','Payment refunded',250,500,400,250],
      ['alice','Payment captured',400,500,400,0], ['alice','Payment authorized',500,500,0,0],
    ]);
    assert.deepEqual(snapshot.activity.map(r => [r.uncaptured,r.outstanding]),[[100,0],[100,150],[100,400],[500,0]]);
    assert.deepEqual((await json(await app.request(other+'/billing?payment=external-1',kim))).activity.map(r => [r.actor,r.authorized,r.captured]), [['kim',900,0]]);
  });
});

test('the last monthly issue unit is consumed only by a committed issue; cancellation and plan changes do not reset usage', async t => {
  const {alice,keys} = fixture(t);
  const app = await testClient(t,{pkg,keys});
  const team = `${spaces}/${(await json(await app.json('POST',spaces,{name:'Intake'},alice),201)).id}`;
  const issue = n => app.json('POST',team+'/issues',{title:`Request ${n}`,details:'Check stock.'},alice);
  const billing = async () => json(await app.request(team+'/billing',alice));
  const sub = (revision,plan,status) => app.json('POST',team+'/billing/subscription',{revision,plan,status},alice);
  const {issue_limit:limit} = await billing();
  for (let n=1;n<limit;n++) assert.equal((await issue(n)).status,201);
  const final = await Promise.all([issue('A'),issue('B')]);
  assert.deepEqual(final.map(r => r.status).sort(),[201,409]);
  assert.equal((await billing()).issues_used,limit);
  const authorize = (revision,reference,cents) => app.json('POST',team+'/billing/authorize',{revision,reference,cents},alice);
  const activate = (revision,payment,reference,extra={}) => app.json('POST',team+'/billing/activate',{revision,payment,reference,...extra},alice);
  assert.equal((await authorize(1,'small',2499)).status,204);
  assert.equal((await authorize(2,'sale',7500)).status,204);
  const before = await billing();
  assert.equal((await activate(3,'sale','cap',{cents:1})).status,422);
  assert.equal((await activate(3,'small','cap')).status,409);
  assert.equal((await activate(2,'sale','cap')).status,409);
  // The collision occurs on the ledger insert, after the plan and revision update.
  assert.equal((await activate(3,'sale','small')).status,409);
  assert.deepEqual(await billing(),before);
  assert.equal((await issue('still full')).status,409);
  assert.equal((await activate(3,'sale','cap')).status,204);
  const upgraded = await billing();
  assert.deepEqual([upgraded.plan,upgraded.status,upgraded.revision,upgraded.period,upgraded.issues_used,upgraded.issue_limit],['team','active',4,before.period,20,200]);
  const [entry,auth] = (await json(await app.request(team+'/billing?payment=sale',alice))).activity;
  assert.deepEqual([entry.revision,entry.actor,entry.event,entry.reference,entry.cents,entry.captured,entry.uncaptured], [4,'alice','Team activated with capture','cap',2500,2500,5000]);
  assert.equal(auth.captured,0);
  assert.equal((await activate(4,'sale','unneeded')).status,409);
  assert.equal((await sub(3,'starter','active')).status,409);
  assert.equal((await sub(4,'starter','active')).status,204);
  // A fresh revision after a manual downgrade must not make the same capture usable again.
  const downgraded = await billing();
  assert.equal((await activate(5,'sale','cap')).status,409);
  assert.deepEqual(await billing(),downgraded);
  assert.equal((await issue('starter again')).status,409);
  assert.equal((await activate(5,'sale','new-cap')).status,204);
  assert.equal((await issue('next')).status,201);
  assert.equal((await sub(6,'starter','active')).status,409);
  assert.equal((await sub(6,'team','canceled')).status,204);
  assert.equal((await issue('canceled')).status,409);
  assert.equal((await app.request(team+'/issues/1',alice)).status,200);
  assert.equal((await sub(7,'team','active')).status,204);
  const finalState = await billing();
  assert.equal(finalState.issues_used,limit+1);
  assert.equal(finalState.revision,8);
  assert.deepEqual(finalState.activity.slice(0,3).map(r => [r.plan,r.status]),[['team','active'],['team','canceled'],['team','active']]);
});

test('an older workspace retains its issue numbers, local access and historical monthly usage after migration', async t => {
  const {alice,kim,keys,database} = fixture(t);
  // Create the pre-subscription schema using the host's real migration ledger,
  // then populate it without invoking any new application logic.
  const catalog = database + '.catalog';
  await t.test('obtain the legacy migration prefix', async t => { await testClient(t,{pkg,keys,database:catalog}); });
  const snapshot = new DatabaseSync(catalog,{readOnly:true});
  let prefix, steps;
  try {
    steps = snapshot.prepare('SELECT id,sql FROM hum_migrations ORDER BY step').all();
    prefix = steps.slice(0, steps.findIndex(step => step.id === 'admin-activity') + 1);
  }
  finally { snapshot.close(); }
  openSql(database,prefix).close();
  const old = new DatabaseSync(database);
  try {
    old.exec(`BEGIN; UPDATE triage_sequence SET next_id=2;
      INSERT INTO triage_workspaces(id,name,next_issue,seats) VALUES(1,'Existing desk',3,1);
      INSERT INTO triage_members(team_id,account,role) VALUES(1,'alice','owner');
      INSERT INTO triage_issues(team_id,id,title,details,reporter,status,revision) VALUES (1,1,'Original','Retain me.','alice','closed',2),(1,2,'Current','Count me.','alice','open',1);
      INSERT INTO triage_activity(team_id,issue_id,revision,actor,event,status,recorded) VALUES
        (1,1,1,'alice','Opened the issue','open','03/01/2001 00:00:00'),(1,1,2,'alice','Resolved the issue','closed',CURRENT_TIMESTAMP),(1,2,1,'alice','Opened the issue','open',CURRENT_TIMESTAMP);
      COMMIT`);
  } finally { old.close(); }
  assert.throws(() => openSql(database,steps), /migrate|constraint/i);
  const repair = new DatabaseSync(database);
  try {
    assert.equal(repair.prepare('SELECT COUNT(*) AS n FROM hum_migrations').get().n,prefix.length);
    assert.equal(repair.prepare("SELECT name FROM sqlite_master WHERE name='triage_subscriptions'").get(),undefined);
    repair.exec("UPDATE triage_activity SET recorded = '2001-03-01 00:00:00' WHERE issue_id=1 AND revision=1");
  } finally { repair.close(); }
  await t.test('current usage counts new issues, not edits from this month', async t => {
    const app = await testClient(t,{pkg,keys,database});
    const team = spaces+'/1';
    const before = await json(await app.request(team+'/billing',alice));
    assert.equal(before.plan,'legacy'); assert.equal(before.issues_used,1); assert.deepEqual(before.activity,[]);
    assert.equal((await app.request(team+'/billing',kim)).status,404);
    const previous = await json(await app.request(team+'/issues/1',alice));
    assert.equal(previous.issue.details,'Retain me.'); assert.equal(previous.issue.revision,2);
    const thread = team + '/issues/1/comments';
    assert.deepEqual(await json(await app.request(thread, alice)), {comments:[], next_before:null});
    assert.equal((await app.json('POST', thread, {body:'Reviewed after upgrade'}, alice)).status,201);
    assert.deepEqual(await json(await app.request(team+'/issues/1',alice)), previous);
    const next = await json(await app.json('POST',team+'/issues',{title:'Third',details:'Still accepting reports.'},alice),201);
    assert.equal(next.id,3);
    assert.equal((await app.json('POST',team+'/billing/subscription',{plan:'starter',status:'active',revision:1},alice)).status,204);
    assert.equal((await app.json('POST',team+'/billing/subscription',{plan:'legacy',status:'active',revision:2},alice)).status,409);
  });
  const offline = new DatabaseSync(database);
  try {
    assert.equal(offline.prepare("SELECT issues_used FROM triage_usage WHERE team_id=1 AND period='2001-03'").get().issues_used,1);
    offline.exec("CREATE TRIGGER stop_billing BEFORE INSERT ON triage_billing_activity BEGIN SELECT RAISE(ABORT,'ledger unavailable'); END; CREATE TRIGGER stop_intake BEFORE INSERT ON triage_activity BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  } finally { offline.close(); }
  await t.test('failed audit inserts roll back the billing revision, issue and usage together', async t => {
    const app = await testClient(t,{pkg,keys,database});
    const team = spaces+'/1', dashboard = async () => json(await app.request(team+'/billing',alice));
    const before = await dashboard();
    assert.equal((await app.json('POST',team+'/billing/subscription',{plan:'team',status:'canceled',revision:2},alice)).status,500);
    assert.equal((await app.json('POST',team+'/billing/authorize',{reference:'must-not-commit',revision:2,cents:10},alice)).status,500);
    assert.equal((await app.json('POST',team+'/issues',{title:'Fourth',details:'Will not persist.'},alice)).status,500);
    assert.deepEqual(await dashboard(),before);
    assert.equal(before.issues_used,2);
    assert.equal((await app.request(team+'/issues/4',alice)).status,404);
  });
});

test('a PostgreSQL revision race commits only the winner and a removed member loses access immediately', {
  skip: !process.env.HUM_TEST_TRIAGE,
}, async t => {
  const database = process.env.HUM_TEST_TRIAGE;
  const {Client} = createRequire(new URL('../host/postgres.mjs', import.meta.url))('pg');
  const admin = new Client({connectionString:database});
  await admin.connect();
  let disposable = false;
  t.after(async () => {
    try { if (disposable) await admin.query('DROP TABLE IF EXISTS public.triage_comments, public.triage_billing_activity, public.triage_usage, public.triage_subscriptions, public.triage_admin_activity, public.triage_activity, public.triage_issues, public.triage_members, public.triage_workspaces, public.triage_sequence, public.hum_migrations'); }
    finally { await admin.end(); }
  });
  assert.equal((await admin.query("SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace LIMIT 1")).rowCount, 0,
    'HUM_TEST_TRIAGE needs a separate, empty disposable PostgreSQL database');
  disposable = true;
  const {alice, bob, keys} = fixture(t);
  await t.test('overlapping writers retain the rejected form', async t => {
    const app = await testClient(t, {pkg, database, keys, writers:2});
    const {id} = await json(await app.json('POST', spaces, {name:'Harbor'}, alice), 201);
    const team = `${spaces}/${id}`;
    assert.equal((await app.json('POST', team + '/invites', {account:'bob'}, alice)).status, 201);
    assert.equal((await app.json('POST', team + '/accept', {}, bob)).status, 204);
    const first = await json(await app.json('POST', team + '/issues', {title:'Receipt', details:'Investigate exporter.'}, alice), 201);
    const path = `/workspaces/${id}/issues/${first.id}`;
    async function overlap(lock, values, pattern, submit) {
      await admin.query('BEGIN');
      let writes;
      try {
        await admin.query(lock, values);
        writes = submit();
        const deadline = Date.now() + 3500;
        for (;;) {
          const locks = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
            AND application_name='hum' AND wait_event_type='Lock' AND query LIKE $1`, [pattern]);
          if (locks.rows[0].n === 2) break;
          assert.ok(Date.now() < deadline, 'expected two waiting writers: ' + pattern);
          await admin.query('SELECT pg_stat_clear_snapshot()');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      } finally { await admin.query('ROLLBACK'); }
      return Promise.all(writes);
    }
    const replies = await overlap('SELECT id FROM triage_issues WHERE team_id=$1 AND id=$2 FOR UPDATE',
      [id, first.id], 'UPDATE triage_issues SET title%', () => ['First <copy>', 'Second <copy>'].map(title => app.form(path + '/edit', {
        title, details:'Changed text', status:'active', assignee:'', revision:'1',
      }, bob)));
    assert.deepEqual(replies.map(r => r.status).sort(), [303,409]);
    const lost = replies.findIndex(r => r.status === 409);
    assert.match(await replies[lost].text(), lost ? /Second &lt;copy&gt;/ : /First &lt;copy&gt;/);
    const snapshot = await json(await app.request('/api' + path, alice));
    assert.equal(snapshot.issue.title, lost ? 'First <copy>' : 'Second <copy>');
    assert.deepEqual(snapshot.activity.map(e => e.revision), [2,1]);
    const thread = path + '/comments', notes = ['Checked <paper>', 'Checked <ink>'];
    const posts = await overlap('LOCK TABLE triage_comments IN SHARE MODE', [], 'INSERT INTO triage_comments%',
      () => notes.map(body => app.form(thread, {form_account:'bob', body}, bob)));
    assert.deepEqual(posts.map(r => r.status).sort(), [303,409]);
    const missed = posts.findIndex(r => r.status === 409);
    const retry = await posts[missed].text();
    assert.match(retry, /Comment not posted/);
    assert.ok(retry.includes(notes[missed].replace('<','&lt;').replace('>','&gt;')));
    const retained = {form_account:'bob', body:notes[missed]};
    const review = await app.form(thread, {...retained, review:'1'}, bob);
    assert.equal(review.status, 200);
    const reviewPage = await review.text();
    assert.ok(reviewPage.includes(notes[1-missed].replace('<','&lt;').replace('>','&gt;')));
    assert.ok(reviewPage.includes(notes[missed].replace('<','&lt;').replace('>','&gt;') + '</textarea>'));
    assert.deepEqual((await json(await app.request('/api' + thread, alice))).comments.map(c => c.body), [notes[1-missed]]);
    assert.equal((await app.form(thread, retained, bob)).status, 303);
    assert.deepEqual((await json(await app.request('/api' + thread, alice))).comments.map(c => c.body), [notes[missed], notes[1-missed]]);
    assert.equal((await app.json('POST', team + '/remove', {account:'bob'}, alice)).status, 204);
    assert.equal((await app.request('/api' + path, bob)).status, 404);
    assert.equal((await app.request(path, bob)).status, 404);
    assert.deepEqual((await json(await app.request(spaces, bob))).workspaces, []);
    assert.equal((await json(await app.request('/api' + path, alice))).activity[0].actor, 'bob');
    for (let i = 0; i < 22; i++) assert.equal((await app.json('POST', team + '/invites', {account:'seat-' + i}, alice)).status, 201);
    const lastSeat = await overlap('SELECT id FROM triage_workspaces WHERE id=$1 FOR UPDATE', [id],
      'UPDATE triage_workspaces SET seats%', () => ['last-a','last-b'].map(account => app.json('POST', team + '/invites', {account}, alice)));
    assert.deepEqual(lastSeat.map(r => r.status).sort(), [201,409]);
    const winner = (await lastSeat.find(r => r.status === 201).json()).account;
    const overview = await json(await app.request(team + '/admin', alice));
    assert.equal(overview.seats_used, 24);
    assert.deepEqual(overview.members.filter(m => m.account.startsWith('last-')).map(m => m.account), [winner]);
    assert.deepEqual(overview.activity.filter(e => e.subject.startsWith('last-')).map(e => [e.event,e.subject]), [['Invitation sent', winner]]);
    const auth = {revision:1,reference:'receipt-42',cents:500};
    assert.equal((await app.json('POST',team+'/billing/authorize',auth,alice)).status,204);
    const captures = await overlap('SELECT team_id FROM triage_subscriptions WHERE team_id=$1 FOR UPDATE',[id],
      'UPDATE triage_subscriptions SET revision%', () => ['cap-a','cap-b'].map(reference =>
        app.json('POST',team+'/billing/settle',{revision:2,kind:'capture',payment:auth.reference,reference,cents:400},alice)));
    assert.deepEqual(captures.map(r => r.status).sort(),[204,409]);
    const ledger = await json(await app.request(team+'/billing?payment=receipt-42',alice));
    assert.deepEqual(ledger.activity.map(r => [r.event,r.captured]),[['Payment captured',400],['Payment authorized',0]]);
    for (let n=2;n<20;n++) assert.equal((await app.json('POST',team+'/issues',{title:'Request '+n,details:'Intake.'},alice)).status,201);
    const lastUnit = await overlap('SELECT team_id FROM triage_usage WHERE team_id=$1 FOR UPDATE',[id],
      'UPDATE triage_usage SET issues_used%', () => ['Intake A','Intake B'].map(title => app.json('POST',team+'/issues',{title,details:'Last unit.'},alice)));
    assert.deepEqual(lastUnit.map(r => r.status).sort(),[201,409]);
    const accepted = await json(lastUnit.find(r => r.status === 201),201);
    const inbox = await json(await app.request(team+'/issues',alice));
    const search = await json(await app.request(team+'/issues?q=INTAKE&status=open&scope=unassigned',alice));
    assert.deepEqual(search.issues.map(r => r.id), [accepted.id]);
    assert.equal(inbox.usage.issues_used,20); assert.equal(accepted.id,20);
    assert.deepEqual(inbox.issues.filter(r => r.title.startsWith('Intake ')).map(r => r.title),[accepted.title]);
    assert.equal((await app.json('POST',team+'/billing/authorize',{revision:3,reference:'team-sale',cents:5000},alice)).status,204);
    const upgrades = await overlap('SELECT team_id FROM triage_subscriptions WHERE team_id=$1 FOR UPDATE',[id],
      'UPDATE triage_subscriptions SET revision%', () => ['upgrade-a','upgrade-b'].map(reference =>
        app.json('POST',team+'/billing/activate',{revision:4,payment:'team-sale',reference},alice)));
    assert.deepEqual(upgrades.map(r => r.status).sort(),[204,409]);
    const upgraded = await json(await app.request(team+'/billing?payment=team-sale',alice));
    assert.deepEqual(upgraded.activity.map(r => [r.revision,r.reference,r.captured]),[[5,upgrades[0].status === 204 ? 'upgrade-a' : 'upgrade-b',2500],[4,'team-sale',0]]);
    assert.deepEqual([upgraded.plan,upgraded.issues_used,upgraded.issue_limit],['team',20,200]);
  });
});
