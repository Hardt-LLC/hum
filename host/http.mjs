import { createHmac, randomBytes } from 'node:crypto';
import { error, readBody } from './worker.mjs';
import { startEngine } from './engine.mjs';
import { createFiles } from './files.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const requestTypes = new Set(['application/json', 'application/x-www-form-urlencoded', 'text/plain']);
const responseTypes = new Map([['json', 'application/json'], ['text', 'text/plain'], ['html', 'text/html']]);
const verbs = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const actions = new Map([['events', 200], ['websocket', 200], ['publish', 204], ['upload', 201], ['download', 200],
  ['png-upload', 201], ['png-redirect', 303], ['png', 200]]);
const saving = kind => kind === 'upload' || kind === 'png-upload' || kind === 'png-redirect';
const localLocation = s => s.startsWith('/') && !s.startsWith('//') && s.length <= 4096 && !/[^\x21-\x7e]|\\/.test(s);
const always = () => true;
const mediaType = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;
const parameter = /;\s*([\w!#$%&'*+.^`|~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([\w!#$%&'*+.^`|~-]+))\s*/y;
const unsupported = () => error(415, 'Unsupported body type or encoding.');
const escapeField = s => /[%\t\r\n]/.test(s) ? s.replaceAll('%', '%25').replaceAll('\t', '%09').replaceAll('\r', '%0D').replaceAll('\n', '%0A') : s;

// Do not parse the target with URL: dot segments, escapes and duplicate query
// keys are application input. IncomingMessage.url uses the wire's Latin-1 bytes.
export function requestType(req) {
  if (req.url.length > 4096) throw error(414, 'Request target is too long.');
  if (!req.url.startsWith('/') || /[^\x21-\x7e]|[#\\]/.test(req.url)) throw error(400, 'Invalid request target.');
  const headers = req.headersDistinct;
  for (const [name, accepted] of [['content-encoding', 'identity'], ['transfer-encoding', 'chunked']]) {
    const values = headers[name];
    if (values && (values.length !== 1 || values[0].trim().toLowerCase() !== accepted)) throw unsupported();
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (headers['transfer-encoding'] || Number(req.headers['content-length']) > 0))
    throw error(400, 'This method requires an empty body.');
  const values = headers['content-type'];
  if (!values) return '';
  if (values.length !== 1) throw unsupported();
  const value = values[0], semicolon = value.indexOf(';');
  const type = (semicolon < 0 ? value : value.slice(0, semicolon)).trim().toLowerCase();
  if (!mediaType.test(type) || type === 'hum/upload') throw unsupported();
  let charset = false, pos = semicolon;
  while (pos >= 0 && pos < value.length) {
    parameter.lastIndex = pos;
    const match = parameter.exec(value);
    if (!match) throw unsupported();
    if (match[1].toLowerCase() === 'charset') {
      if (charset || !/^utf-?8$/i.test(match[2] ?? match[3])) throw unsupported();
      charset = true;
    }
    pos = parameter.lastIndex;
  }
  return type;
}

function decodeReply(bytes) {
  const reply = JSON.parse(utf8.decode(bytes));
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) ||
      Object.keys(reply).length !== 6 + Number(reply.route !== undefined) + Number(reply.conflict !== undefined) ||
      (reply.conflict !== undefined && typeof reply.conflict !== 'string') ||
      (reply.route !== undefined && (typeof reply.route !== 'string' || !reply.route.startsWith('/') || reply.route.length > 4096 || /[?#\p{Cc}]/u.test(reply.route))) ||
      !Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 ||
      !(responseTypes.has(reply.kind) || reply.kind === 'empty' || reply.kind === 'redirect' || actions.get(reply.kind) === reply.status) ||
      typeof reply.body !== 'string' || typeof reply.title !== 'string' || typeof reply.allow !== 'string' || typeof reply.location !== 'string')
    throw new Error('Invalid response.');
  const {allow, location} = reply;
  if (allow && (allow.length > 64 || /[^A-Z ,]/.test(allow) || !allow.split(',').every(v => verbs.has(v.trim()))))
    throw new Error('Invalid Allow header.');
  if ((reply.kind === 'redirect' ? reply.status !== 303 || !localLocation(location) : location !== '') ||
      (reply.kind === 'png-redirect' && !localLocation(reply.body)))
    throw new Error('Invalid redirect.');
  return reply;
}

// Redis transports only an ID and attempt. Payload, retry deadlines and the
// authority to perform that attempt stay in SQL. The host never retries a write.
function ticket(value) {
  const pair = JSON.parse(value);
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}(?::[0-9]{1,10})?$/.test(pair[0]) || !Number.isInteger(pair[1]) || pair[1] < 1 || pair[1] > 10)
    throw error(503, 'Invalid job ticket.');
  return pair;
}

function prepareJob(reply) {
  if (actions.has(reply.kind)) throw error(500, 'Jobs cannot perform HTTP actions.');
}

async function schedule(send, shared, role, frameTimeoutMs) {
  if (!shared) return send(`TICK\t${Math.floor(Date.now() / 1000)}\n`);
  const claim = await shared.claim(role, frameTimeoutMs);
  if (!claim) return;
  if (claim.ticket) {
    const [id, attempt] = ticket(claim.ticket);
    await send(`PERFORM\t${id}\t${attempt}\n`);
  } else {
    const reply = await send(`RESERVE\t${Math.floor(Date.now() / 1000)}\n`);
    if (reply.status === 200) {
      ticket(reply.body);
      return claim.finish(reply.body); // Publish only after SQL commit.
    }
  }
  await claim.finish();
}

// A shell stamp detects stale tabs. It grants no access and carries neither
// session credentials nor a readable username or list of roles.
function pageActor(key, principal, identity) {
  if (!principal) return 'public';
  return createHmac('sha256', key).update(JSON.stringify(['hum-visit', principal, identity?.roles, identity?.session])).digest('base64url');
}

// Admission includes bodies still arriving and requests waiting for a worker.
export async function httpApplication(worker, render, pageCsp, options) {
  const {access, streams, operations, admit} = options;
  const files = createFiles(options);
  // Reject unsafe public assets before committing an account-store migration.
  const accounts = access?.open && await access.open(options.expectedFiles?.accounts);
  if (accounts) worker.closed.then(accounts.close);
  const engine = await startEngine(worker, decodeReply, options);
  // Only the primary writer schedules ticks, even with parallel HTTP writes.
  let clock, ticking = false;
  const stopScheduling = () => clearInterval(clock);
  if (worker.jobs) {
    clock = setInterval(async () => {
      if (ticking || !engine.available()) return;
      ticking = true;
      try {
        await engine.schedule(send => schedule(send, options.shared, options.jobRole, worker.frameTimeoutMs), prepareJob);
      } catch (cause) {
        // Redis can reconnect before the SQL commit finishes. Losing the old
        // lease abandons this tick, not the worker or its other SQL lanes.
        if (options.shared && (cause.code === 'HUM_REDIS_UNAVAILABLE' || !options.shared.available)) return;
        stopScheduling();
        worker.stop(error(503, 'Job scheduler unavailable.'));
      } finally { ticking = false; }
    }, 1000).unref();
    worker.closed.then(stopScheduling);
  }
  // A client can disconnect while an accepted credential derivation is in
  // flight. Drain it before the primary worker releases its account store.
  const accountTasks = new Set();
  const admissionLimit = 32;
  let admitted = 0;
  function enter() {
    if (!engine.available()) throw error(503, 'HTTP application unavailable.');
    if (admitted >= admissionLimit) throw error(503, 'HTTP application busy.');
    admitted++;
  }
  // The only trusted sources of the principal, session bit and correlation
  // ID are the host's authentication and tracing layers, never HTTP fields.
  function exchange(method, url, user, identity, type, body, trace, res, active, upload) {
    let line = `${method}\t${escapeField(url)}\t${escapeField(user)}\t${escapeField(type)}\t${escapeField(body)}`;
    if (identity?.session && worker.sessionField) line += '\tsession';
    if (identity?.roles?.length && worker.roles) line += `\troles=${identity.roles.join(',')}`;
    if (worker.traced) line += `\ttrace=${trace.requestId}`;
    return engine.exchange(method, line + '\n', res, res ? trace : undefined, active, reply => {
      // A socket message is a POST, but only an explicit publish accepts it.
      if (reply.kind === 'publish') return streams.publication(reply, active);
      if (!res) throw error(400, 'Expected a channel publication.');
      if (saving(reply.kind)) {
        if (!upload || method === 'DELETE' || (reply.kind !== 'png-redirect' && reply.body !== '')) throw error(400, 'Expected a file write.');
        return files.save(upload, reply.kind !== 'upload');
      }
      if (actions.has(reply.kind)) throw error(405, 'This response requires a read route.');
    });
  }
  return {
    files:{database:engine.file, accounts:accounts?.file},
    get available() { return engine.available(); },
    saturation: () => ({admitted, limit:admissionLimit, queued:engine.queued}),
    settled: () => Promise.all([engine.settled(), Promise.allSettled(accountTasks)]),
    stopScheduling,
    async serve(req, res, user, type, path, trace) {
      // Charge account traffic to the verified principal and credential failures,
      // sign-in and redirects to the transport. A scrape never needs a worker.
      const account = access?.account(path);
      let identity;
      if (access && !account) {
        try { identity = await access(req, res, path, type, undefined, user); }
        catch (cause) { admit(res, user); throw cause; }
      }
      const principal = identity?.user ?? user;
      const active = identity?.active ?? always;
      admit(res, principal);
      if (identity?.redirect) return identity.redirect();
      if (operations.scrape(req, res, path)) return;
      enter();
      try {
        if (account) {
          const body = await readBody(req);
          if (body && !requestTypes.has(type)) throw unsupported();
          const task = access(req, res, path, type, body, user, (body, status) => {
            res.writeHead(status, {'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp,
              'Referrer-Policy': 'same-origin'}).end(render({title: 'Account · Hum', body}));
          });
          accountTasks.add(task);
          try { await task; } finally { accountTasks.delete(task); }
          return;
        }
        let actor;
        if (req.method === 'POST' && req.headers['x-hum-visit'] !== undefined) {
          actor = options.pageKey && pageActor(options.pageKey, principal, identity);
          if (req.headers['x-hum-visit'] !== actor) {
            res.setHeader('X-Hum-Visit', 'reload');
            throw error(409, 'The page identity changed. Reload before submitting.');
          }
        }
        const upgrade = streams.isUpgrade(res);
        if (!upgrade && await files.serve(req, res, path)) return;
        const upload = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && files.handles(type)
          ? await files.read(req, type) : undefined;
        const body = upload ? upload.body : await readBody(req);
        if (!upload && body && !requestTypes.has(type)) throw unsupported();
        const reply = await exchange(req.method, req.url, principal, identity,
          upload ? 'hum/upload' : type, body, trace, res, active, upload);
        if (res.destroyed || !reply) return;
        operations.reply(res, trace, reply);
        if (upgrade && reply.kind !== 'websocket') throw error(reply.status >= 400 ? reply.status : 400, 'Upgrade denied.');
        if (reply.kind === 'download' || reply.kind === 'png') {
          if (!['GET', 'HEAD'].includes(req.method)) throw error(400, 'Expected a file read.');
          return await files.download(req, res, reply.body, reply.kind === 'png');
        }
        if (saving(reply.kind)) {
          if (!upload || !['POST', 'PUT', 'PATCH'].includes(req.method)) throw error(400, 'Expected a file write.');
          if (reply.kind === 'png-redirect') res.writeHead(303, {Location:reply.body}).end();
          else res.writeHead(201, {'Content-Type': 'application/json; charset=utf-8'}).end(upload.body);
          return;
        }
        if (reply.kind === 'publish' && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method))
          throw error(405, 'Publishing requires a write route.');
        if (reply.kind === 'events' || reply.kind === 'websocket') {
          const submit = async text => {
            admit(null, principal);
            enter();
            try {
              const result = await exchange('POST', req.url, principal, identity, 'text/plain', text, trace, null, active);
              return result.kind === 'publish';
            } finally { admitted--; }
          };
          await streams.reply(req, res, reply, {active, submit});
          return;
        }
        if (reply.allow && (reply.status === 405 || req.method === 'OPTIONS')) res.setHeader('Allow', reply.allow);
        if (reply.kind === 'redirect') res.setHeader('Location', reply.location);
        const mime = responseTypes.get(reply.kind);
        if (mime) res.setHeader('Content-Type', `${mime}; charset=utf-8`);
        // Only worker-rendered pages can opt in. Account, upload and host
        // error pages retain script-src 'none', even when the app has a module.
        let nonce;
        if (reply.kind === 'html') {
          if (options.pageScript) {
            nonce = randomBytes(18).toString('base64');
            actor ??= pageActor(options.pageKey, principal, identity);
          }
          res.setHeader('Content-Security-Policy', nonce ? pageCsp.replace("script-src 'none'", `script-src 'nonce-${nonce}'`) : pageCsp);
          res.setHeader('Referrer-Policy', 'same-origin'); // Native same-origin POSTs must retain their Origin.
        }
        res.writeHead(reply.status);
        if (!mime || req.method === 'HEAD' || [204, 205, 304].includes(reply.status)) res.end();
        else res.end(reply.kind === 'html' ? render(reply, nonce, actor, req.method === 'GET') : reply.body);
      } catch (cause) {
        // Browser-native file forms can fail in the parser or the pre-commit
        // save, before a Rattle page can be returned. Keep API errors as JSON.
        if (type !== 'multipart/form-data' || req.headers['sec-fetch-mode'] !== 'navigate' || !req.headers.accept?.includes('text/html') ||
            ![400, 413, 415, 422, 507].includes(cause.status) || res.destroyed || res.headersSent) throw cause;
        if (!req.complete) res.shouldKeepAlive = false;
        const message = cause.message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        res.writeHead(cause.status, {'Content-Type':'text/html; charset=utf-8', 'Content-Security-Policy':pageCsp}).end(render({
          title:'Upload not saved', body:`<main class="access"><h1>Upload not saved</h1><p role="alert">${message}</p><p>Go back to choose another file.</p></main>`}));
      } finally { admitted--; }
    },
  };
}
