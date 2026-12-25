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
import { devEnv } from './worker.mjs';

const [pkg, mode] = process.argv.slice(2);
const checkOnly = mode === '--check';
const loopback = '127.0.0.1';
const checks = [];
let stage = 'starting the inbox with temporary accounts';

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

function requireResult(ok) {
  if (!ok) throw new Error('Unexpected preview response.');
}

// Use the real HTTP dispatcher and cookie host without accepting requests from
// other local clients during setup. Never follow redirects or print a response.
async function verify(server) {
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
      requireResult(res.statusCode === status);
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
    const second = await create(other, spaces, {name:'Another team'});
    requireResult(Number.isSafeInteger(workspace.id) && workspace.id !== second.id);
    const team = `/workspaces/${workspace.id}`, api = '/api' + team;
    const title = `Request ${marker}`, details = `Details ${randomBytes(12).toString('hex')}`;
    const issue = await create(owner, api + '/issues', {title, details});
    requireResult(Number.isSafeInteger(issue.id) && issue.revision === 1);
    const page = `${team}/issues/${issue.id}`, path = '/api' + page;
    const original = await read(owner, path);
    requireResult(isDeepStrictEqual(original.issue, issue) && issue.title === title && issue.details === details);
    for (const target of [team, page]) requireResult((await send(owner, target, 200)).body.includes(title));
    checks.push(stage);

    const edit = {title:'Updated request', details:'New details', status:'active', assignee:'', revision:1};
    const hidden = ({body}) => requireResult(!body.includes(marker) && !body.includes(details));
    for (const visitor of [null, other]) {
      stage = visitor ? 'another team cannot read or edit the issue' : 'signed-out visitors cannot read or edit the issue';
      const denied = visitor ? 404 : 401;
      const directory = await send(visitor, spaces, visitor ? 200 : 401);
      hidden(directory);
      if (visitor) {
        const rows = JSON.parse(directory.body).workspaces;
        requireResult(rows.length === 1 && rows[0].id === second.id);
      }
      for (const target of [api + '/issues', path]) hidden(await send(visitor, target, denied));
      for (const target of [team, page]) {
        const result = await send(visitor, target, visitor ? 404 : 303, 'GET', undefined, true);
        if (!visitor) requireResult(result.headers.location === endpoint);
        hidden(result);
      }
      hidden(await send(visitor, path, denied, 'PATCH', edit));
      hidden(await send(visitor, page + '/edit', denied, 'POST', new URLSearchParams(edit), true));
      requireResult(isDeepStrictEqual(await read(owner, path), original));
      checks.push(stage);
    }

    stage = 'member access after invitation, acceptance and removal';
    await create(owner, api + '/invites', {account});
    hidden(await send(other, path, 404));
    await send(other, api + '/accept', 204, 'POST', {});
    requireResult(isDeepStrictEqual((await read(other, path)).issue, issue));
    await send(other, api + '/admin', 403);
    await send(other, path, 200, 'PATCH', edit);
    const saved = (await read(owner, path)).issue;
    requireResult(saved.title === edit.title && saved.revision === 2);
    await send(owner, api + '/remove', 204, 'POST', {account});
    await send(other, path, 404);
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
    server = createServer({command:resolve('hum'), args:['worker', pkg], workerEnv, css:join(pkg, 'app.css'),
      accounts:join(dir, 'accounts.sqlite'), database:':memory:', requestsPerMinute:240});
    for (const signal of signals) process.on(signal, stop);
    await server.probe();
    await verify(server);
    if (checkOnly || stopping) return;
    stage = 'opening the local preview';
    const port = await listen(server);
    if (stopping) return;
    console.log('Sample inbox checks passed:');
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
  if (checkOnly) console.log(JSON.stringify({ok:true, checks}));
} catch {
  if (checkOnly) console.log(JSON.stringify({ok:false, checks, failed:stage}));
  console.error(`Preview stopped: could not verify ${stage}. Run ./hum doctor and check the inbox routes. Do not bypass sign-in.`);
  process.exitCode = 1;
}
