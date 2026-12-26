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
import { readSamples, workspaceReadPath } from './triage-reads.mjs';
import { devEnv } from './worker.mjs';

const [pkg, mode] = process.argv.slice(2);
const checkOnly = mode === '--check';
const loopback = '127.0.0.1';
const checks = [];
let stage = 'starting the inbox with temporary accounts';
let workspaceReads, activeRead;

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

class CheckFailed extends Error {}

function requireResult(ok, reason) {
  if (!ok) throw new CheckFailed(reason);
}

function inspectReads(patterns) {
  stage = 'reading registered workspace routes';
  requireResult(Array.isArray(patterns) && patterns.every(p =>
    typeof p === 'string' && p.startsWith('/') && !/[?#%\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p)));
  const reads = new Set(patterns);
  requireResult(reads.size === patterns.length && reads.delete('/') && reads.delete('/api/workspaces'));
  for (const route of ['/workspaces/:team', '/api/workspaces/:team/issues',
    '/workspaces/:team/issues/:issue', '/api/workspaces/:team/issues/:issue']) {
    activeRead = route;
    requireResult(reads.has(route), 'Missing a required inbox route.');
  }
  activeRead = undefined;
  workspaceReads = [...reads].sort();
}

// Use the real HTTP dispatcher and cookie host without accepting requests from
// other local clients during setup. Never follow redirects or print a response.
async function verify(server, observed) {
  stage = 'loading preview.json samples for registered reads';
  const samples = readSamples(pkg);
  requireResult(Object.keys(samples).every(path => workspaceReads.includes(path)), 'Remove samples for unregistered routes.');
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
      if (data) headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
      const req = request({host:loopback, port, agent, path, method, headers, signal:AbortSignal.timeout(10000)});
      const pending = once(req, 'response');
      req.end(form ? data.toString() : JSON.stringify(data));
      const [res] = await pending;
      let body = '';
      res.setEncoding('utf8');
      for await (const chunk of res) body += chunk;
      requireResult(res.statusCode === status, `Expected HTTP ${status}, received ${res.statusCode}.`);
      if (activeRead && cookie) {
        // A literal or a more specific pattern can shadow a sample URL. A
        // successful reply from a different handler proves nothing here.
        requireResult(observed.id === res.headers['x-request-id'] && observed.route === activeRead,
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
    const account = (await read(other, spaces)).account;
    requireResult(account && account !== (await read(owner, spaces)).account);
    checks.push(stage);

    stage = 'owner access to the inbox and issue';
    const marker = randomBytes(12).toString('hex');
    const workspace = await create(owner, spaces, {name:`Team ${marker}`});
    const decoy = randomBytes(12).toString('hex');
    const second = await create(other, spaces, {name:`Team ${decoy}`});
    requireResult(Number.isSafeInteger(workspace.id) && Number.isSafeInteger(second.id) && workspace.id !== second.id);
    const team = `/workspaces/${workspace.id}`, api = '/api' + team;
    const title = `Request ${marker}`, details = `Details ${randomBytes(12).toString('hex')}`;
    const issue = await create(owner, api + '/issues', {title, details});
    const twin = await create(other, `${spaces}/${second.id}/issues`, {title:`Request ${decoy}`, details:`Details ${decoy}`});
    requireResult(Number.isSafeInteger(issue.id) && issue.id === twin.id && issue.revision === 1);
    const page = `${team}/issues/${issue.id}`, path = '/api' + page;
    const hidden = ({body}) => requireResult(!body.includes(marker) && !body.includes(details), 'Response exposed private sample data.');

    stage = 'binding workspace read samples';
    const targets = workspaceReads.map(pattern => {
      activeRead = pattern;
      const target = workspaceReadPath(pattern, workspace.id, issue.id, samples[pattern]);
      requireResult(target, 'Use :team and supply the extra path parameters in preview.json.');
      return {pattern, target, html:!pattern.startsWith('/api/')};
    });
    stage = 'owner access to workspace reads';
    let original;
    for (const {pattern, target, html} of targets) {
      activeRead = pattern;
      const reply = await send(owner, target, 200, 'GET', undefined, html);
      requireResult(!reply.body.includes(decoy), 'Response mixed data from different teams.');
      if (target === team || target === page) requireResult(reply.body.includes(title));
      if (target === path) {
        original = JSON.parse(reply.body);
        requireResult(isDeepStrictEqual(original.issue, issue) && issue.title === title && issue.details === details);
      }
      // A query scoped only by issue number can appear correct for the first
      // team. Exercise the other owner with the same issue number as well.
      const peer = workspaceReadPath(pattern, second.id, twin.id, samples[pattern]);
      hidden(await send(other, peer, 200, 'GET', undefined, html));
    }
    activeRead = undefined;
    checks.push(stage);

    async function deniedReads(visitor) {
      for (const {pattern, target, html} of targets) {
        activeRead = pattern;
        const reply = await send(visitor, target, visitor ? 404 : html ? 303 : 401, 'GET', undefined, html);
        if (!visitor && html) requireResult(reply.headers.location === endpoint);
        hidden(reply);
      }
      activeRead = undefined;
    }
    const edit = {title:'Updated request', details:'New details', status:'active', assignee:'', revision:1};
    for (const visitor of [null, other]) {
      stage = visitor ? 'another team cannot read or edit' : 'signed-out visitors cannot read or edit';
      const denied = visitor ? 404 : 401;
      const directory = await send(visitor, spaces, visitor ? 200 : 401);
      hidden(directory);
      const home = await send(visitor, '/', visitor ? 200 : 303, 'GET', undefined, true);
      hidden(home);
      if (visitor) {
        const rows = JSON.parse(directory.body).workspaces;
        requireResult(rows.length === 1 && rows[0].id === second.id);
      } else requireResult(home.headers.location === endpoint);
      await deniedReads(visitor);
      hidden(await send(visitor, path, denied, 'PATCH', edit));
      hidden(await send(visitor, page + '/edit', denied, 'POST', new URLSearchParams(edit), true));
      requireResult(isDeepStrictEqual(await read(owner, path), original));
      checks.push(stage);
    }

    stage = 'pending invitations do not grant workspace reads';
    await create(owner, api + '/invites', {account});
    await deniedReads(other);
    checks.push(stage);
    stage = 'accepted member access and admin denial';
    await send(other, api + '/accept', 204, 'POST', {});
    requireResult(isDeepStrictEqual((await read(other, path)).issue, issue));
    await send(other, api + '/admin', 403);
    const updated = `Updated ${marker}`;
    await send(other, path, 200, 'PATCH', {...edit, title:updated, details});
    const saved = (await read(owner, path)).issue;
    requireResult(saved.title === updated && saved.revision === 2);
    checks.push(stage);
    stage = 'removal revokes workspace reads';
    await send(owner, api + '/remove', 204, 'POST', {account});
    await deniedReads(other);
    checks.push(stage);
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
      accounts:join(dir, 'accounts.sqlite'), database:':memory:', requestsPerMinute:240, onReadRoutes:inspectReads,
      log(entry) {
        if (activeRead && entry.event === 'request') {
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
    console.log(`Sample inbox checks passed (${workspaceReads.length} workspace GET routes):`);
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
  if (checkOnly) console.log(JSON.stringify({ok:true, checks, workspaceReads}));
} catch (error) {
  // Never include app responses, sample values, cookies or parser diagnostics.
  const reason = error instanceof CheckFailed && error.message ? error.message : undefined;
  if (checkOnly) console.log(JSON.stringify({ok:false, checks, failed:stage, route:activeRead, reason}));
  const route = activeRead ? ` (GET ${activeRead})` : '';
  console.error(`Preview stopped: could not verify ${stage}${route}. ${reason ?? 'Run ./hum doctor and check the inbox routes.'} Do not bypass sign-in.`);
  process.exitCode = 1;
}
