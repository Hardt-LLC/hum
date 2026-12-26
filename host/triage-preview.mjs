// A disposable hosted Triage preview. Only the instance that passed the checks
// can serve the browser. Do not inherit the regular server's storage or identity.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { Agent, createServer as httpServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { endpoint, sessionHost } from './auth.mjs';
import { createServer } from './server.mjs';
import { previewWrite, readSamples, workspacePath } from './triage-samples.mjs';
import { devEnv } from './worker.mjs';

const [pkg, mode] = process.argv.slice(2);
const checkOnly = mode === '--check';
const loopback = '127.0.0.1';
const checks = [], reads = [], writes = [];
const inspection = {routes:inspectRoutes};
let stage = 'starting the inbox with temporary accounts', active;

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

class CheckFailed extends Error {}

function requireResult(ok, reason) {
  if (!ok) throw new CheckFailed(reason);
}

function inspectRoutes(routes) {
  stage = 'reading registered workspace routes';
  requireResult(Array.isArray(routes));
  const seen = new Set();
  for (const entry of routes) {
    requireResult(Array.isArray(entry) && entry.length === 2);
    const [method, pattern] = entry;
    requireResult(['GET','POST','PUT','PATCH','DELETE'].includes(method) && typeof pattern === 'string' &&
      pattern.startsWith('/') && !/[?#%\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(pattern));
    const key = `${method} ${pattern}`;
    requireResult(!seen.has(key));
    seen.add(key);
    if (['GET /', 'GET /api/workspaces', 'POST /workspaces', 'POST /api/workspaces'].includes(key)) continue;
    const route = {method, pattern, key, html:!pattern.startsWith('/api/')};
    (method === 'GET' ? reads : writes).push(route);
  }
  for (const key of ['GET /', 'GET /api/workspaces', 'POST /workspaces', 'POST /api/workspaces',
    'GET /workspaces/:team', 'GET /api/workspaces/:team/issues', 'GET /workspaces/:team/issues/:issue',
    'GET /api/workspaces/:team/issues/:issue', 'POST /workspaces/:team/issues/:issue/edit',
    'PATCH /api/workspaces/:team/issues/:issue']) {
    requireResult(seen.has(key), `Missing required inbox route: ${key}.`);
  }
  const byKey = (a, b) => a.key < b.key ? -1 : 1;
  reads.sort(byKey);
  writes.sort(byKey);
}

// Recipes belong to exact method/pattern pairs. Only the built-in invitation
// acceptance can succeed for a pending invitee. Projects cannot set a policy.
function inboxWrites(account, pending, payment, edit) {
  const rules = new Map();
  for (const root of ['/workspaces/:team', '/api/workspaces/:team']) {
    const form = !root.startsWith('/api/');
    function add(path, body, phase = 'owner', admin = false, method = 'POST') {
      rules.set(`${method} ${root}${path}`, {phase, admin, input(user) {
        const fields = typeof body === 'function' ? body(user) : body;
        return form ? new URLSearchParams(fields) : fields;
      }});
    }
    add('/issues', {title:'Another request', details:'Test only'});
    add('/issues/:issue/comments', user => form ? {body:'Sample comment', form_account:user} : {body:'Sample comment'});
    add('/issues/:issue' + (form ? '/edit' : ''), edit, 'owner', false, form ? 'POST' : 'PATCH');
    add('/invites', {account:'new-' + pending}, 'owner', true);
    add('/cancel', {account:pending}, 'owner', true);
    add('/accept', {}, 'invited');
    add('/remove', {account}, 'member', true);
    add('/grant', {account}, 'member', true);
    add('/revoke', {account}, 'delegated', true);
    add('/billing/authorize', {revision:2, reference:'another', cents:100}, 'owner', true);
    add('/billing/settle', {revision:2, payment, reference:'capture', kind:'capture', cents:100}, 'owner', true);
    add('/billing/activate', {revision:2, payment, reference:'activate'}, 'owner', true);
    add('/billing/subscription', {revision:2, plan:'team', status:'active'}, 'owner', true);
  }
  return rules;
}

function bindSamples(first, second, builtins) {
  stage = 'loading preview.json samples';
  const samples = readSamples(pkg);
  for (const route of reads) {
    active = route;
    const fields = samples[route.pattern];
    route.target = workspacePath(route.pattern, first.team, first.issue, fields);
    route.peer = workspacePath(route.pattern, second.team, second.issue, fields);
    requireResult(route.target && route.peer, 'Use :team and supply the extra path parameters in preview.json.');
    delete samples[route.pattern];
  }
  for (const route of writes) {
    active = route;
    const rule = builtins.get(route.key);
    if (rule) {
      requireResult(!Object.hasOwn(samples, route.key), 'Do not replace a built-in write sample.');
      Object.assign(route, rule);
      route.target = workspacePath(route.pattern, first.team, first.issue);
      route.peer = workspacePath(route.pattern, second.team, second.issue);
    } else {
      const sample = samples[route.key];
      const own = previewWrite(route.pattern, first.team, first.issue, sample);
      const peer = previewWrite(route.pattern, second.team, second.issue, sample);
      requireResult(own && peer, 'Use :team and provide a write sample keyed by method and pattern in preview.json.');
      Object.assign(route, {phase:'owner', target:own.target, peer:peer.target, input:() => own.data});
      delete samples[route.key];
    }
  }
  active = undefined;
  requireResult(!Object.keys(samples).length, 'Remove samples for unregistered routes.');
}

// Use the real HTTP dispatcher and cookie host without accepting requests from
// other local clients during setup. Never follow redirects or print a response.
async function verify(server, observed) {
  const token = randomBytes(32).toString('hex');
  const probe = httpServer((req, res) => {
    if (req.headers['x-hum-probe'] !== token) return res.writeHead(403).end();
    server.emit('request', req, res);
  });
  const agent = new Agent({keepAlive:true});
  try {
    const port = await listen(probe);
    const host = sessionHost(port);
    async function send(cookie, path, status, method = 'GET', data, html = false) {
      const headers = {Host:host, Origin:`http://${host}`, 'X-Hum-Probe':token};
      if (cookie) headers.Cookie = cookie;
      if (html) headers.Accept = 'text/html';
      const form = data instanceof URLSearchParams;
      const payload = form ? data.toString() : JSON.stringify(data);
      if (payload !== undefined) {
        headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = request({host:loopback, port, agent, path, method, headers, signal:AbortSignal.timeout(10000)});
      const pending = once(req, 'response');
      req.end(payload);
      const [res] = await pending;
      let body = '';
      res.setEncoding('utf8');
      for await (const chunk of res) body += chunk;
      requireResult(Array.isArray(status) ? status.includes(res.statusCode) : res.statusCode === status,
        `Expected HTTP ${status}, received ${res.statusCode}.`);
      if (active && cookie) {
        // A literal or a more specific pattern can shadow a sample URL.
        requireResult(observed.id === res.headers['x-request-id'] && observed.route === active.pattern,
          'The sample did not reach the registered handler.');
      }
      return {body, headers:res.headers};
    }
    async function signup() {
      const form = new URLSearchParams({action:'signup', username:'test-' + randomBytes(8).toString('hex'),
        password:randomBytes(24).toString('base64url')});
      const response = await send(null, endpoint, 303, 'POST', form);
      const cookie = response.headers['set-cookie']?.[0]?.split(';')[0];
      requireResult(cookie && response.headers.location === '/');
      return cookie;
    }
    const spaces = '/api/workspaces';
    stage = 'sign-in with separate test accounts';
    const owner = await signup(), other = await signup();
    const read = async (cookie, path) => JSON.parse((await send(cookie, path, 200)).body);
    const create = async (cookie, path, data) => JSON.parse((await send(cookie, path, 201, 'POST', data)).body);
    const account = (await read(other, spaces)).account, ownerId = (await read(owner, spaces)).account;
    requireResult(account && ownerId && account !== ownerId);
    checks.push(stage);

    stage = 'creating isolated sample workspaces';
    const marker = randomBytes(12).toString('hex'), decoy = randomBytes(12).toString('hex');
    const form = new URLSearchParams({name:`Team ${decoy}`});
    await send(null, '/workspaces', 401, 'POST', form, true);
    await send(null, spaces, 401, 'POST', {name:'Test'});
    const workspace = await create(owner, spaces, {name:`Team ${marker}`});
    await send(other, '/workspaces', 303, 'POST', form, true);
    const [second] = (await read(other, spaces)).workspaces;
    requireResult(Number.isSafeInteger(workspace.id) && Number.isSafeInteger(second.id) && workspace.id !== second.id);
    const team = `/workspaces/${workspace.id}`, api = '/api' + team;
    const title = `Request ${marker}`, details = `Details ${randomBytes(12).toString('hex')}`;
    const issue = await create(owner, api + '/issues', {title, details});
    const twin = await create(other, `${spaces}/${second.id}/issues`, {title:`Request ${decoy}`, details:`Details ${decoy}`});
    requireResult(Number.isSafeInteger(issue.id) && issue.id === twin.id && issue.revision === 1);
    const page = `${team}/issues/${issue.id}`, path = '/api' + page;
    const hidden = ({body}) => requireResult(!body.includes(marker) && !body.includes(details), 'Response exposed private sample data.');
    const first = {cookie:owner, account:ownerId, team:workspace.id, issue:issue.id};
    const peer = {cookie:other, account, team:second.id, issue:twin.id};
    const edit = {title:'Updated request', details:'New details', status:'active', assignee:'', revision:1};
    const pending = 'pending-' + randomBytes(8).toString('hex'), payment = 'test-' + randomBytes(8).toString('hex');
    bindSamples(first, peer, inboxWrites(account, pending, payment, edit));

    stage = 'preparing matching comments, invitations and local payment records';
    for (const {cookie, team, issue} of [first, peer]) {
      const base = `${spaces}/${team}`;
      await create(cookie, `${base}/issues/${issue}/comments`, {body:`Test comment ${cookie === owner ? marker : decoy}`});
      await create(cookie, base + '/invites', {account:pending});
      await send(cookie, base + '/billing/authorize', 204, 'POST', {revision:1, reference:payment, cents:3000});
    }
    stage = 'owner access to workspace reads';
    let original;
    for (const route of reads) {
      active = route;
      const reply = await send(owner, route.target, 200, 'GET', undefined, route.html);
      requireResult(!reply.body.includes(decoy), 'Response mixed data from different teams.');
      if (route.target === team || route.target === page) requireResult(reply.body.includes(title));
      if (route.target === path) {
        original = JSON.parse(reply.body);
        requireResult(isDeepStrictEqual(original.issue, issue) && issue.title === title && issue.details === details);
      }
      hidden(await send(other, route.peer, 200, 'GET', undefined, route.html));
    }
    active = undefined;
    checks.push(stage);

    // Only one request is in flight on this private listener. The SQL worker
    // rolls a trial back even on success; no sample consumes another's input.
    async function trial(route, visitor, denial, space = first) {
      active = route;
      const data = route.input(visitor?.account);
      const result = {team:space.team};
      const success = route.html ? [200,201,204,303] : [200,201,204];
      inspection.trial = result;
      let reply;
      try {
        reply = await send(visitor?.cookie, space === first ? route.target : route.peer,
          denial ?? success, route.method, data, route.html);
      } finally { inspection.trial = undefined; }
      requireResult(result.result !== 'outside', 'Write affected another workspace or an unscoped table.');
      if (denial) {
        hidden(reply);
        requireResult(!result.result || result.result === 'unchanged', 'Refused write changed sample data before rollback.');
      } else {
        requireResult(result.result === 'scoped', 'Expected a change to the sample workspace. Check the handler and input.');
        if (space === peer) hidden(reply);
        else requireResult(!reply.body.includes(decoy), 'Write response exposed the other workspace.');
      }
      active = undefined;
    }
    stage = 'owner writes stay in their own workspace';
    for (const route of writes) {
      if (route.phase !== 'owner') continue;
      await trial(route, first);
      await trial(route, peer, undefined, peer);
    }
    checks.push(stage);

    async function checkVisitor(visitor, invited = false) {
      for (const route of reads) {
        active = route;
        const reply = await send(visitor?.cookie, route.target, visitor ? 404 : route.html ? 303 : 401, 'GET', undefined, route.html);
        if (!visitor && route.html) requireResult(reply.headers.location === endpoint);
        hidden(reply);
      }
      active = undefined;
      for (const route of writes) {
        if (invited && route.phase === 'invited') await trial(route, visitor);
        else await trial(route, visitor, visitor ? 404 : 401);
      }
      requireResult(isDeepStrictEqual(await read(owner, path), original), 'The original issue or its history changed.');
      checks.push(stage);
    }
    for (const visitor of [null, peer]) {
      stage = visitor ? 'another team cannot read or write' : 'signed-out visitors cannot read or write';
      const directory = await send(visitor?.cookie, spaces, visitor ? 200 : 401);
      hidden(directory);
      const home = await send(visitor?.cookie, '/', visitor ? 200 : 303, 'GET', undefined, true);
      hidden(home);
      if (visitor) {
        const rows = JSON.parse(directory.body).workspaces;
        requireResult(rows.length === 1 && rows[0].id === second.id);
      } else requireResult(home.headers.location === endpoint);
      await checkVisitor(visitor);
    }

    stage = 'pending invitations permit acceptance, not workspace access';
    await create(owner, api + '/invites', {account});
    await checkVisitor(peer, true);
    stage = 'accepted member access and admin denial';
    await send(other, api + '/accept', 204, 'POST', {});
    requireResult(isDeepStrictEqual((await read(other, path)).issue, issue));
    await send(other, api + '/admin', 403);
    for (const route of writes) {
      if (route.admin) await trial(route, peer, 403);
      if (route.phase === 'member') await trial(route, first);
    }
    await send(owner, api + '/grant', 204, 'POST', {account});
    for (const route of writes) if (route.phase === 'delegated') await trial(route, first);
    await send(owner, api + '/revoke', 204, 'POST', {account});
    // Commit a real member edit separately; leave revision 1 intact for the
    // removed-member probes, including edits that require a current revision.
    const extra = await create(owner, api + '/issues', {title:'Member edit', details});
    const extraPath = `${api}/issues/${extra.id}`;
    const updated = `Updated ${marker}`;
    await send(other, extraPath, 200, 'PATCH', {...edit, title:updated, details});
    const saved = (await read(owner, extraPath)).issue;
    requireResult(saved.title === updated && saved.revision === 2);
    checks.push(stage);
    stage = 'removal revokes workspace reads and writes';
    await send(owner, api + '/remove', 204, 'POST', {account});
    await checkVisitor(peer);
  } finally {
    agent.destroy();
    probe.close();
    probe.closeAllConnections();
  }
}

async function preview() {
  const dir = mkdtempSync(join(tmpdir(), 'hum-preview-'));
  const stopped = Promise.withResolvers();
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'];
  let server, stopping = false;
  function stop() {
    stopping = true;
    stopped.resolve();
    server.drain();
  }
  try {
    const workerEnv = devEnv();
    if (process.env.HUM_LOCAL_RATTLE) workerEnv.HUM_LOCAL_RATTLE = process.env.HUM_LOCAL_RATTLE;
    const observed = {};
    server = createServer({command:resolve('hum'), args:['worker', pkg], workerEnv, css:join(pkg, 'app.css'),
      accounts:join(dir, 'accounts.sqlite'), database:':memory:', requestsPerMinute:240, preview:inspection,
      log(entry) {
        if (active && entry.event === 'request') {
          observed.id = entry.requestId;
          observed.route = entry.route;
        }
      }});
    for (const signal of signals) process.on(signal, stop);
    await server.probe();
    await verify(server, observed);
    if (checkOnly || stopping) return;
    stage = 'opening the local preview';
    const port = await listen(server);
    if (stopping) return;
    console.log(`Sample inbox checks passed (${reads.length} workspace reads, ${writes.length} writes):`);
    for (const check of checks) console.log(`  - ${check}`);
    console.log('Create a throwaway account and workspace. Use sample data only. Ctrl+C discards this preview.');
    console.log(`http://${sessionHost(port)}${endpoint}?signup`);
    await stopped.promise;
  } finally {
    try { await server?.drain(); }
    finally {
      for (const signal of signals) process.off(signal, stop);
      rmSync(dir, {recursive:true, force:true});
    }
  }
}

try {
  if (!pkg || (mode !== undefined && !checkOnly) || process.argv.length > 4) throw new Error('Invalid arguments.');
  await preview();
  if (checkOnly) console.log(JSON.stringify({ok:true, checks, workspaceReads:reads.map(r => r.pattern), workspaceWrites:writes.map(r => r.key)}));
} catch (error) {
  // Never include app responses, sample values, cookies or parser diagnostics.
  const reason = error instanceof CheckFailed && error.message ? error.message : undefined;
  if (checkOnly) console.log(JSON.stringify({ok:false, checks, failed:stage, method:active?.method, route:active?.pattern, reason}));
  const route = active ? ` (${active.key})` : '';
  console.error(`Preview stopped: could not verify ${stage}${route}. ${reason ?? 'Run ./hum doctor and check the inbox routes.'} Do not bypass sign-in.`);
  process.exitCode = 1;
}
