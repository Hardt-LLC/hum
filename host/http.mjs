import { error, readBody } from './worker.mjs';
import { startEngine } from './engine.mjs';
import { endpoint } from './auth.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const requestTypes = new Set(['application/json', 'application/x-www-form-urlencoded', 'text/plain']);
const responseTypes = new Map([['json', 'application/json'], ['text', 'text/plain'], ['html', 'text/html']]);
const verbs = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const mediaType = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;
const parameter = /;\s*([\w!#$%&'*+.^`|~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([\w!#$%&'*+.^`|~-]+))\s*/y;
const unsupported = () => error(415, 'Unsupported body type or encoding.');
const escapeField = s => s.replaceAll('%', '%25').replaceAll('\t', '%09').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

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
  if (!mediaType.test(type)) throw unsupported();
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
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || Object.keys(reply).length !== 6 ||
      !Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 ||
      !(responseTypes.has(reply.kind) || reply.kind === 'empty' || reply.kind === 'redirect') ||
      typeof reply.body !== 'string' || typeof reply.title !== 'string' || typeof reply.allow !== 'string' || typeof reply.location !== 'string')
    throw new Error('Invalid response.');
  const {allow, location} = reply;
  if (allow && (allow.length > 64 || /[^A-Z ,]/.test(allow) || !allow.split(',').every(v => verbs.has(v.trim()))))
    throw new Error('Invalid Allow header.');
  if (reply.kind === 'redirect' ? reply.status !== 303 || !location.startsWith('/') || location.startsWith('//') ||
      location.length > 4096 || /[^\x21-\x7e]|\\/.test(location) : location !== '')
    throw new Error('Invalid redirect.');
  return reply;
}

// Admission includes bodies still arriving and requests waiting for a worker.
export async function httpApplication(worker, render, pageCsp, options) {
  const engine = await startEngine(worker, decodeReply, options);
  let admitted = 0;
  return {
    get available() { return engine.available(); },
    settled: engine.settled,
    async serve(req, res, user, type, path) {
      if (!engine.available()) throw error(503, 'HTTP application unavailable.');
      if (admitted >= 32) throw error(503, 'HTTP application busy.');
      admitted++;
      try {
        const {access} = options;
        // Only the session endpoint accepts credentials in a form. Reject an
        // anonymous app upload before it can hold a body slot open.
        let identity;
        if (access && path !== endpoint) {
          identity = access(req, res, path, type, undefined, user);
          if (!identity) return;
        }
        const body = await readBody(req);
        if (body && !requestTypes.has(type)) throw unsupported();
        if (access && path === endpoint) {
          access(req, res, path, type, body, user, (body, status) => {
            res.writeHead(status, {'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pageCsp,
              'Referrer-Policy': 'same-origin'}).end(render({title: 'Account · Hum', body}));
          });
          return;
        }
        // A cookie may have been revoked or expired during an upload.
        if (identity?.session && body) identity = access(req, res, path, type, undefined, user);
        const session = identity?.session && worker.sessionField;
        const line = [req.method, req.url, identity?.user ?? user, type, body].map(escapeField).join('\t') + (session ? '\tsession\n' : '\n');
        const reply = await engine.exchange(req.method, line, res);
        if (res.destroyed || !reply) return;
        if (reply.allow && (reply.status === 405 || req.method === 'OPTIONS')) res.setHeader('Allow', reply.allow);
        if (reply.kind === 'redirect') res.setHeader('Location', reply.location);
        const mime = responseTypes.get(reply.kind);
        if (mime) res.setHeader('Content-Type', `${mime}; charset=utf-8`);
        if (reply.kind === 'html') {
          res.setHeader('Content-Security-Policy', pageCsp);
          res.setHeader('Referrer-Policy', 'same-origin'); // Native same-origin POSTs must retain their Origin.
        }
        res.writeHead(reply.status);
        if (!mime || req.method === 'HEAD' || [204, 205, 304].includes(reply.status)) res.end();
        else res.end(reply.kind === 'html' ? render(reply) : reply.body);
      } finally { admitted--; }
    },
  };
}
