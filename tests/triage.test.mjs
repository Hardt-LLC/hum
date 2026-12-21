import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { testClient } from '../host/testing.mjs';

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

test('an unconfigured inbox reveals no workspace and writes nothing for an anonymous visitor', async t => {
  const app = await testClient(t, {pkg});
  assert.match(await (await app.request('/')).text(), /HUM_ACCOUNTS/);
  assert.equal((await app.request(spaces)).status, 401);
  assert.equal((await app.form('/workspaces', {name:'Ghost'}, {headers:{'X-Hum-User':'alice'}})).status, 401);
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

test('filtered pages retain their boundary and duplicate invitations do not consume seats', async t => {
  const {alice, keys} = fixture(t);
  const app = await testClient(t, {pkg, keys});
  const {id} = await json(await app.json('POST', spaces, {name:'Support'}, alice), 201);
  const team = `${spaces}/${id}`, issues = team + '/issues';
  for (let n = 1; n <= 14; n++) {
    const draft = {title:`Issue ${n}`, details:'A real intake note.'};
    const created = await json(await app.json('POST', issues, draft, alice), 201);
    if (n === 7) await json(await app.json('PATCH', `${issues}/${created.id}`, {...draft,status:'closed',assignee:'alice',revision:1}, alice));
  }
  const q = '?scope=unassigned&status=open';
  const first = await json(await app.request(issues + q, alice));
  assert.deepEqual(first.issues.map(r => r.id), [14,13,12,11,10,9,8,6,5,4,3,2]);
  const last = await json(await app.request(`${issues}${q}&before=${first.next_before}`, alice));
  assert.deepEqual(last.issues.map(r => r.id), [1]); assert.equal(last.next_before, null);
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

test('a PostgreSQL revision race commits only the winner and a removed member loses access immediately', {
  skip: !process.env.HUM_TEST_TRIAGE,
}, async t => {
  const database = process.env.HUM_TEST_TRIAGE;
  const {Client} = createRequire(new URL('../host/postgres.mjs', import.meta.url))('pg');
  const admin = new Client({connectionString:database});
  await admin.connect();
  let disposable = false;
  t.after(async () => {
    try { if (disposable) await admin.query('DROP TABLE IF EXISTS public.triage_admin_activity, public.triage_activity, public.triage_issues, public.triage_members, public.triage_workspaces, public.triage_sequence, public.hum_migrations'); }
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
  });
});
