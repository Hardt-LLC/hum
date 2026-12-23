import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const tools = process.env.HUM_ROSTER_TOOLS, pg = process.env.HUM_TEST_ROSTER_PORT;
const run = promisify(execFile);
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUM_')));

async function fixture(t, postgres, machine = false) {
  assert.ok(isAbsolute(tools), 'HUM_ROSTER_TOOLS must be absolute');
  const cli = join(tools, 'hum'), cwd = join(tools, 'roster');
  const root = await mkdtemp(join(tmpdir(), 'hum-roster-'));
  const state = join(root, 'state'), secure = join(root, 'secure'), keys = join(secure, 'keys');
  let child, stopped;
  async function stop() { if (child) { child.kill(); await stopped; child = undefined; } }
  t.after(async () => { try { await stop(); } finally { await rm(root, {recursive:true, force:true}); } });
  await Promise.all([mkdir(secure, {mode:0o700}), mkdir(state, {mode:0o700})]);
  const env = {...clean, HUM_NATIVE_KEYS:keys, HUM_NATIVE_WORKERS:'3', ...(postgres ? {HUM_NATIVE_PG_PORT:pg} : {HUM_NATIVE_SQLITE:state})};
  async function account(op, name, ...options) {
    return (await run(cli, ['account', op, name, keys, ...options], {cwd, env:clean})).stdout.trim();
  }
  const owner = await account('add', 'director');
  const reader = await account('add', 'analyst', '--roles', 'ops');
  const outsider = await account('add', 'visitor');
  const bot = machine ? await account('add', 'directory-sync', '--roles', 'machine-only,ops') : null;
  if (machine) Object.assign(env, {HUM_NATIVE_LOGIN:'1', HUM_NATIVE_SESSION_TTL:'900'});
  const reserve = createServer().listen(0, '127.0.0.1'); await once(reserve, 'listening');
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  function http(key, path, body, form = false) {
    const headers = key ? {Authorization:`Bearer ${key}`} : {};
    if (body !== undefined) Object.assign(headers, {Origin:origin, 'Content-Type':form ? 'application/x-www-form-urlencoded' : 'application/json'});
    return fetch(origin + path, {headers, redirect:'manual', method:body === undefined ? 'GET' : 'POST',
      body:body === undefined ? undefined : form ? new URLSearchParams(body) : JSON.stringify(body), signal:AbortSignal.timeout(5000)});
  }
  async function start() {
    child = spawn(cli, ['serve', String(port)], {cwd, env, stdio:['ignore','ignore','pipe']});
    let log = ''; child.stderr.setEncoding('utf8').on('data', data => { log = (log + data).slice(-2048); });
    stopped = once(child, 'close');
    const deadline = Date.now() + 15000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      try { const res = await http(null, '/'); assert.equal(res.status, 401); await res.arrayBuffer(); return; }
      catch (e) { if (!['ECONNREFUSED','ECONNRESET'].includes(e.cause?.code)) throw e; await delay(40); }
    }
    throw Error(`Roster did not start: ${log}`);
  }
  // The SQLite supervisor owns the database exclusively; change fault-injection indexes offline.
  async function changeIndex(sql) {
    assert.equal(postgres, false);
    await stop();
    const disk = new DatabaseSync(join(state, 'app.sqlite'));
    try { disk.exec(sql); } finally { disk.close(); }
    await start();
  }
  await start();
  return {http, start, stop, changeIndex, account, owner, reader, outsider, bot, origin};
}

async function expectStatus(promise, status) {
  const r = await promise;
  if (r.status !== status) assert.fail(`Expected HTTP ${status}, got ${r.status}: ${await r.text()}`);
  return r;
}
async function json(promise, status = 200) { return (await expectStatus(promise, status)).json(); }
const orgs = '/api/orgs';
for (const postgres of [false, true]) {
  test(`machine keys require a matching role, tenant and current service scope (${postgres ? 'PostgreSQL' : 'SQLite'})`, {
    skip: !tools || (postgres && !pg), timeout:60000,
  }, async t => {
    const {http, origin, owner, outsider, reader, bot, account, stop, start} = await fixture(t, postgres, true);
    const bid = 'acct_' + await account('id','directory-sync'), rid = 'acct_' + await account('id','analyst');
    const {id} = await json(http(owner, orgs, {name:'Service office'}), 201);
    const other = await json(http(outsider, orgs, {name:'Separate office'}), 201);
    const api = `${orgs}/${id}`, otherApi = `${orgs}/${other.id}`, base = `${api}/service-accounts`, entry = `${base}/${bid}`;
    const page = `/orgs/${id}/service-accounts`, services = `${api}/services`, draft = {name:'Control room',contact:'Help desk'};
    const offer = await json(http(outsider, `${otherApi}/invitations`, {account:bid}), 201);
    await expectStatus(http(owner, `${api}/members`, {account:bid}), 201); // A misplaced human grant must not authorize a machine.
    for (const path of [orgs, '/api/invitations', api, `${api}/members`, `${api}/invitations`, `${api}/audit`, base, page, '/edge/metrics', '/edge/subject', '/docs', '/openapi.json']) {
      await expectStatus(http(bot,path),403);
    }
    await expectStatus(http(bot,orgs,{name:'Not a person'}),403);
    await expectStatus(http(bot,`/api/invitations/${other.id}/accept`,{revision:offer.revision}),403);
    await expectStatus(http(bot,`/api/invitations/${other.id}/decline`,{revision:offer.revision}),403);
    await expectStatus(http(bot,services),404);
    await expectStatus(http(outsider,base),404);
    await expectStatus(http(outsider,base,{account:bid,scope:'write'}),404);
    await expectStatus(http(owner,base,{account:bid,scope:'owner'}),422);
    await expectStatus(http(owner,base,{account:bid,scope:'read',key:'unexpected'}),422);
    const invalid = await expectStatus(http(owner,page,{account:bot,scope:'read'},true),422);
    assert.ok(!(await invalid.text()).includes(bot), 'the grant form echoed a bearer key');
    // An accidental machine grant for an ordinary native subject cannot elevate that subject.
    await expectStatus(http(owner,base,{account:rid,scope:'write'}),201);
    await expectStatus(http(reader,services),404);
    await expectStatus(http(owner,`${api}/members`,{account:rid}),201);
    await expectStatus(http(reader,services,draft),403);
    await expectStatus(http(reader,base),403);
    await expectStatus(http(reader,base,{account:bid,scope:'write'}),403);
    const added = await expectStatus(http(owner,page,{account:bid,scope:'read'},true),303);
    assert.equal(added.headers.get('location'),page);
    const list = (await json(http(owner,base))).service_accounts;
    const read = list.find(r => r.account === bid);
    assert.equal(read.scope,'read');
    const {revision} = read;
    await expectStatus(http(owner,base,{account:bid,scope:'write'}),409);
    await expectStatus(http(outsider,`${otherApi}/service-accounts`,{account:bid,scope:'read'}),409);
    await expectStatus(http(reader,`${entry}/scope`,{scope:'write',revision}),403);
    await expectStatus(http(reader,`${entry}/revoke`,{revision}),403);
    assert.deepEqual((await json(http(bot,services))).services,[]);
    await expectStatus(http(bot,services,draft),403);
    await expectStatus(http(bot,`/orgs/${id}/services`),403);
    await expectStatus(http(bot,`${otherApi}/services`),404);
    await expectStatus(http(bot,`${otherApi}/services`,draft),404);
    // Neither a browser cookie nor a derived bearer session is the provisioned key.
    const login = await expectStatus(http(null,'/_hum/native/login',{key:bot},true),403);
    assert.equal(login.headers.get('set-cookie'),null);
    await expectStatus(fetch(origin + '/_hum/native/session',{method:'POST',headers:{Authorization:`Bearer ${bot}`}}),403);
    const edits = await Promise.all([1,2].map(() => http(owner,`${entry}/scope`,{scope:'write',revision})));
    assert.deepEqual(edits.map(r => r.status).sort(),[200,409]);
    const write = await edits.find(r => r.status === 200).json();
    const service = await json(http(bot,services,draft),201), record = `${services}/${service.id}`;
    assert.deepEqual(await json(http(bot,record)),service);
    await expectStatus(http(bot,`${otherApi}/services/${service.id}`),404);
    await expectStatus(http(bot,`${entry}/revoke`,{revision:write.revision}),403);
    await expectStatus(http(owner,`${entry}/revoke`,{revision}),409);
    await stop(); const rotated = await account('rotate','directory-sync'); await start();
    await expectStatus(http(bot,record),401);
    const edited = await json(http(rotated,record,{...draft,contact:'Duty desk',revision:service.revision}));
    const limited = await json(http(owner,`${entry}/scope`,{scope:'read',revision:write.revision}));
    await expectStatus(http(rotated,record,{...draft,revision:edited.revision}),403);
    const revoked = await expectStatus(http(owner,`${page}/${bid}/revoke`,{revision:limited.revision},true),303);
    assert.equal(revoked.headers.get('location'),page);
    await expectStatus(http(rotated,record),404);
    await expectStatus(http(owner,`${entry}/scope`,{scope:'write',revision:limited.revision}),409);
    await expectStatus(http(outsider,`${otherApi}/service-accounts`,{account:bid,scope:'write'}),409);
    assert.deepEqual((await json(http(owner,base))).service_accounts.map(r => r.account),[rid]);
    // A delayed first grant or a rotated credential cannot resurrect a revoked identity.
    await expectStatus(http(owner,page,{account:bid,scope:'read'},true),409);
    await expectStatus(http(owner,base,{account:bid,scope:'write'}),409);
    await expectStatus(http(owner,`${entry}/revoke`,{revision:limited.revision}),409);
    await stop();
    const retired = await account('rotate','directory-sync');
    const fresh = await account('add','directory-sync-2','--roles','machine-only');
    const fid = 'acct_' + await account('id','directory-sync-2');
    await start();
    await expectStatus(http(retired,record),404);
    await expectStatus(http(fresh,record),404);
    await expectStatus(http(owner,base,{account:fid,scope:'read'}),201);
    assert.equal((await json(http(fresh,record))).contact,'Duty desk');
    await expectStatus(http(retired,record),404);
    const events = (await json(http(owner,`${api}/audit`))).events;
    assert.deepEqual(events.filter(e => e.target === bid && e.event.startsWith('machine.')).map(e => e.event),
      ['machine.revoked','machine.scope','machine.scope','machine.granted']);
    assert.deepEqual(events.filter(e => e.actor === bid).map(e => e.event),['service.edited','service.added']);
    assert.ok(!(await json(http(reader,`${api}/audit`))).events.some(e => e.event.startsWith('machine.')));
    assert.ok(!JSON.stringify(events).includes(bot) && !JSON.stringify(events).includes(rotated));
  });
  test(`targeted invitations, consent and revocation (${postgres ? 'PostgreSQL' : 'SQLite'})`, {
    skip: !tools || (postgres && !pg), timeout:60000,
  }, async t => {
    const {http, owner, reader, outsider, account, changeIndex} = await fixture(t, postgres);
    const oid = 'acct_' + await account('id', 'director'), rid = 'acct_' + await account('id', 'analyst');
    const {id} = await json(http(owner, orgs, {name:'Harbor & Coast'}), 201);
    const other = await json(http(outsider, orgs, {name:'Other office'}), 201);
    const api = `${orgs}/${id}`, sent = `${api}/invitations`, cancel = `${sent}/${rid}/cancel`;
    const inbox = '/api/invitations', response = `${inbox}/${id}`, members = `${api}/members`;
    const invite = () => json(http(owner, sent, {account:rid}), 201);
    await expectStatus(http(owner, sent, {account:oid}), 409);
    await expectStatus(http(owner, sent, {account:rid,role:'editor'}), 422);
    await expectStatus(http(owner, sent, {account:reader}), 422);
    await expectStatus(http(outsider, sent, {account:rid}), 404);
    const first = await invite();
    assert.equal(first.account, rid);
    const version = {revision:first.revision};
    await expectStatus(http(owner, sent, {account:rid}), 409);
    assert.deepEqual((await json(http(owner, sent))).invitations.map(i => i.account), [rid]);
    assert.deepEqual((await json(http(outsider, inbox))).invitations, []);
    assert.deepEqual((await json(http(reader, inbox))).invitations, [{org_id:id,name:'Harbor & Coast',revision:first.revision}]);
    assert.deepEqual((await json(http(reader, orgs))).organizations, []);
    await expectStatus(http(reader, api + '/audit'), 404);
    await expectStatus(http(reader, sent), 404);
    await expectStatus(http(reader, cancel, version), 404);
    await expectStatus(http(outsider, response + '/accept', version), 404);
    await expectStatus(http(owner, response + '/decline', version), 404);
    await expectStatus(http(reader, `${inbox}/${other.id}/accept`, version), 404);
    await expectStatus(http(outsider, `${orgs}/${other.id}/invitations/${rid}/cancel`, version), 404);
    await expectStatus(http(reader, response + '/accept', {...version,account:oid}), 422);
    const receipt = await expectStatus(http(owner, `/orgs/${id}/invitations/${rid}/cancel`, version, true), 303);
    assert.equal(receipt.headers.get('location'), `/orgs/${id}/invitations`);
    await expectStatus(http(reader, response + '/accept', version), 409);
    await expectStatus(http(owner, cancel, version), 409);
    const second = await invite();
    await expectStatus(http(reader, response + '/decline', version), 409);
    await expectStatus(http(owner, cancel, version), 409);
    await expectStatus(http(reader, response + '/decline', {revision:second.revision}), 204);
    await expectStatus(http(reader, response + '/accept', {revision:second.revision}), 409);
    assert.deepEqual((await json(http(reader, inbox))).invitations, []);
    assert.deepEqual((await json(http(reader, orgs))).organizations, []);
    const third = await invite();
    if (!postgres) {
      await changeIndex(`CREATE UNIQUE INDEX deny_accept_event ON roster_events(org_id) WHERE revision >= ${third.revision}`);
      const failed = await http(reader, response + '/accept', {revision:third.revision});
      assert.ok([409,500].includes(failed.status));
      assert.deepEqual((await json(http(reader, orgs))).organizations, []);
      assert.equal((await json(http(reader, inbox))).invitations[0].revision, third.revision);
      await changeIndex('DROP INDEX deny_accept_event');
    }
    const answers = await Promise.all([0,1].map(() => http(reader, response + '/accept', {revision:third.revision})));
    assert.deepEqual(answers.map(r => r.status).sort(), [201,409]);
    const joined = await answers.find(r => r.status === 201).json();
    assert.equal(joined.account, rid); assert.equal(joined.role, 'reviewer');
    await expectStatus(http(reader, sent), 403);
    await expectStatus(http(reader, sent, {account:oid}), 403);
    await expectStatus(http(reader, cancel, {revision:third.revision}), 403);
    await expectStatus(http(owner, sent, {account:rid}), 409);
    await expectStatus(http(reader, api + '/services', {name:'No',contact:'Write'}), 403);
    const revoke = `${members}/${rid}/revoke`;
    await expectStatus(http(owner, revoke, {revision:joined.revision}), 204);
    await expectStatus(http(reader, response + '/accept', {revision:third.revision}), 409);
    const fourth = await invite();
    const direct = await json(http(owner, members, {account:rid}), 201);
    assert.deepEqual((await json(http(reader, inbox))).invitations, []);
    await expectStatus(http(owner, revoke, {revision:direct.revision}), 204);
    await expectStatus(http(reader, response + '/accept', {revision:fourth.revision}), 409);
    await expectStatus(http(reader, api), 404);
    const events = (await json(http(owner, api + '/audit'))).events.reverse();
    assert.deepEqual(events.slice(1).map(e => [e.event,e.actor,e.target]), [
      ['invitation.sent',oid,rid], ['invitation.canceled',oid,rid], ['invitation.sent',oid,rid],
      ['invitation.declined',rid,rid], ['invitation.sent',oid,rid], ['invitation.accepted',rid,rid],
      ['member.revoked',oid,rid], ['invitation.sent',oid,rid], ['member.added',oid,rid], ['member.revoked',oid,rid],
    ]);
    assert.match(events.at(-2).detail, /pending invitation/);
    assert.deepEqual(events.map(e => e.revision), [1,2,3,4,5,6,7,8,9,10,11]);
    assert.deepEqual((await json(http(outsider, `${orgs}/${other.id}/audit`))).events.map(e => e.event), ['organization.created']);
  });

  test(`invitation pages keep recipient and organization cursors separate (${postgres ? 'PostgreSQL' : 'SQLite'})`, {
    skip: !tools || (postgres && !pg), timeout:60000,
  }, async t => {
    const {http, owner, reader, outsider, account} = await fixture(t, postgres);
    const rid = 'acct_' + await account('id', 'analyst');
    const ids = [];
    for (let n = 0; n < 13; n++) {
      const {id} = await json(http(owner, orgs, {name:`Office ${n}`}), 201);
      ids.unshift(id);
      await expectStatus(http(owner, `${orgs}/${id}/invitations`, {account:rid}), 201);
    }
    const inbox = '/api/invitations';
    const page = await json(http(reader, inbox));
    const tail = await json(http(reader, `${inbox}?before=${page.next_before}`));
    assert.deepEqual([...page.invitations,...tail.invitations].map(i => i.org_id), ids);
    assert.equal(tail.next_before,null);
    assert.deepEqual((await json(http(outsider, `${inbox}?before=${page.next_before}`))).invitations, []);
    const sent = `${orgs}/${ids[0]}/invitations`;
    const accounts = [rid];
    for (let n = 1; n <= 12; n++) {
      const account = 'acct_' + n.toString(16).padStart(64, '0');
      accounts.unshift(account);
      await expectStatus(http(owner, sent, {account}), 201);
    }
    const queue = await json(http(owner, sent));
    const last = await json(http(owner, `${sent}?before=${queue.next_before}`));
    assert.deepEqual([...queue.invitations,...last.invitations].map(i => i.account), accounts);
    assert.equal(last.next_before,null);
    const org = `${orgs}/${ids[0]}`;
    const member = 'acct_' + await account('id', 'visitor');
    await expectStatus(http(owner, org + '/members', {account:member}), 201);
    assert.equal((await json(http(owner, org + '/audit'))).events[1].target, accounts[0]);
    const visible = await json(http(outsider, org + '/audit'));
    assert.deepEqual(visible.events.map(e => e.event), ['member.added','organization.created']);
    assert.equal(visible.next_before, null);
    const html = await (await expectStatus(http(outsider, `/orgs/${ids[0]}/audit`), 200)).text();
    assert.ok(!html.includes(accounts[0]) && !html.includes('Invitation sent'));
  });

  test(`private directory, access reviews and service stewardship (${postgres ? 'PostgreSQL' : 'SQLite'})`, {
    skip: !tools || (postgres && !pg), timeout:60000,
  }, async t => {
    const {http, owner, reader, outsider, account, stop, start, changeIndex} = await fixture(t, postgres);
    const oid = 'acct_' + await account('id', 'director'), rid = 'acct_' + await account('id', 'analyst');
    const directory = await json(http(owner, orgs));
    assert.equal(directory.account, oid); assert.match(oid, /^acct_[0-9a-f]{64}$/);
    assert.deepEqual(directory.organizations, []);
    const {id} = await json(http(owner, orgs, {name:'Field & Forge'}), 201);
    const api = `${orgs}/${id}`, page = `/orgs/${id}`;
    const other = await json(http(outsider, orgs, {name:'Separate ledger'}), 201);
    const otherService = await json(http(outsider, `${orgs}/${other.id}/services`, {name:'Separate service',contact:'Other desk'}), 201);
    assert.deepEqual((await json(http(outsider, orgs))).organizations.map(o => o.id), [other.id]);
    const missing = await json(http(outsider, `${orgs}/2147483646`), 404);
    for (const suffix of ['', '/members','/services','/audit',`/services/${otherService.id}`]) {
      assert.deepEqual(await json(http(outsider, api + suffix), 404), missing);
    }
    await expectStatus(http(outsider, api + '/services', {name:'Different',contact:'Visitor'}), 404);
    assert.match(await (await expectStatus(http(owner, page), 200)).text(), /Field &amp; Forge/);
    await expectStatus(http(owner, api + '/members', {account:'analyst'}), 422);
    await expectStatus(http(owner, api + '/members', {account:reader}), 422);
    const rejected = await expectStatus(http(owner, page + '/members', {account:reader}, true), 422);
    assert.ok(!(await rejected.text()).includes(reader), 'the form echoed a sign-in key');
    await expectStatus(http(owner, api + '/members', {account:rid, role:'owner'}), 422);
    await expectStatus(http(reader, '/edge/metrics'), 204);
    await expectStatus(http(owner, '/edge/metrics'), 403);
    const added = await json(http(owner, api + '/members', {account:rid}), 201);
    assert.equal(added.role, 'reviewer');
    const member = api + '/members/' + rid;
    await expectStatus(http(owner, api + '/members', {account:rid}), 409);
    const entries = (await json(http(owner, api + '/members'))).members;
    const protectedOwner = entries.find(m => m.account === oid);
    for (const [action, body] of [['role',{role:'editor'}], ['revoke',{}]]) {
      await expectStatus(http(owner, `${api}/members/${oid}/${action}`, {revision:protectedOwner.revision,...body}), 409);
    }
    await expectStatus(http(reader, member + '/role', {role:'editor',revision:added.revision}), 403);
    const draft = {name:'Telemetry intake',contact:'Platform desk · #ingest'};
    await expectStatus(http(reader, api + '/services', draft), 403);
    const roleChange = await json(http(owner, member + '/role', {role:'editor',revision:added.revision}));
    await expectStatus(http(reader, `${api}/services/${otherService.id}`), 404);
    await expectStatus(http(reader, `${api}/services/${otherService.id}`, {...draft,revision:otherService.revision}), 404);
    await expectStatus(http(owner, member + '/revoke', {revision:added.revision}), 409);
    await expectStatus(http(reader, `${orgs}/${other.id}/services/${otherService.id}`), 404);
    const svc = await json(http(reader, api + '/services', draft), 201);
    const service = `${api}/services/${svc.id}`;
    assert.equal((await json(http(owner, service))).contact, draft.contact);
    await expectStatus(http(reader, service, {...draft,revision:svc.revision,actor:oid}), 422);
    const revisions = await Promise.all(['Pager desk','Service desk'].map(contact => http(reader, service, {...draft,contact,revision:svc.revision})));
    assert.deepEqual(revisions.map(r => r.status).sort(), [200,409]);
    const saved = await revisions.find(r => r.status === 200).json();
    assert.equal((await json(http(owner, service))).contact, saved.contact);
    assert.equal((await json(http(outsider, `${orgs}/${other.id}/services/${otherService.id}`))).contact, 'Other desk');
    const checked = await json(http(owner, member + '/review', {revision:roleChange.revision}));
    assert.ok(checked.reviewed);
    if (!postgres) {
      // Admit the last event but not the next one.
      await changeIndex(`CREATE UNIQUE INDEX deny_audit ON roster_events(org_id) WHERE revision >= ${checked.revision}`);
      const failed = await http(owner, member + '/revoke', {revision:checked.revision});
      assert.ok([409,500].includes(failed.status), `unexpected rollback status ${failed.status}`);
      assert.equal((await json(http(reader, service))).contact, saved.contact);
      const failedEdit = await http(reader, service, {...draft,contact:'Lost change',revision:saved.revision});
      assert.ok([409,500].includes(failedEdit.status));
      assert.equal((await json(http(owner, service))).contact, saved.contact);
      await changeIndex('DROP INDEX deny_audit');
    }
    const waiting = await json(http(outsider, `${orgs}/${other.id}/invitations`, {account:rid}), 201);
    const oldKey = reader;
    await stop(); const rotated = await account('rotate', 'analyst'); await start();
    assert.equal((await json(http(rotated, orgs))).account, rid);
    assert.deepEqual((await json(http(rotated, '/api/invitations'))).invitations.map(i => [i.org_id,i.revision]), [[other.id,waiting.revision]]);
    await expectStatus(http(oldKey, service), 401);
    assert.equal((await json(http(rotated, service))).contact, saved.contact);
    const receipt = await expectStatus(http(owner, `${page}/members/${rid}/revoke`, {revision:checked.revision}, true), 303);
    assert.equal(receipt.headers.get('location'), page + '/members');
    assert.deepEqual((await json(http(rotated, orgs))).organizations, []);
    await expectStatus(http(rotated, service), 404);
    await expectStatus(http(rotated, service, {...draft,revision:saved.revision}), 404);
    const events = (await json(http(owner, api + '/audit'))).events.reverse();
    assert.deepEqual(events.map(e => e.event), ['organization.created','member.added','member.role','service.added','service.edited','member.reviewed','member.revoked']);
    assert.deepEqual(events.map(e => e.actor), [oid,oid,oid,rid,rid,oid,oid]);
    assert.deepEqual(events.map(e => e.revision), [1,2,3,4,5,6,7]);
    assert.equal(events.at(-1).target, rid); assert.ok(events.every(e => e.recorded));
    const older = await json(http(owner, `${api}/audit?before=4`));
    assert.deepEqual(older.events.map(e => e.revision), [3,2,1]);
    assert.equal(older.next_before, null);
    await expectStatus(http(owner, `${api}/members?before=0`), 400);
    const readded = await json(http(owner, api + '/members', {account:rid}), 201);
    assert.ok(readded.revision > checked.revision);
    assert.equal(readded.reviewed,null); assert.equal(readded.role,'reviewer');
    await expectStatus(http(owner, member + '/revoke', {revision:checked.revision}), 409);
    await stop(); await account('remove','analyst'); const replacement = await account('add','analyst'); await start();
    const replacementDirectory = await json(http(replacement,orgs));
    assert.notEqual(replacementDirectory.account,rid); assert.deepEqual(replacementDirectory.organizations,[]);
    assert.deepEqual((await json(http(replacement, '/api/invitations'))).invitations, []);
    await expectStatus(http(replacement, `/api/invitations/${other.id}/accept`, {revision:waiting.revision}), 404);
    await expectStatus(http(replacement, service), 404);
  });
}
