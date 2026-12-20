import { callbackEndpoint, endpoint, sessionHost } from './auth.mjs';
import { requestType } from './http.mjs';
import { createQuota, permittedSite } from './policy.mjs';
import { error } from './worker.mjs';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const privatePaths = new Set(['/_hum', '/hum.js', '/app.css', '/healthz', '/readyz']);
const denied = () => error(403, 'Request not permitted.');
const unrestricted = () => 0;

function origins(values) {
  const invalid = () => new TypeError('Expected exact HTTP or HTTPS origins.');
  if (!Array.isArray(values)) throw invalid();
  for (const value of values) {
    if (typeof value !== 'string' || !/^https?:\/\/(?:[a-z0-9_.-]+|\[[0-9a-f:]+\])(?::[0-9]+)?$/.test(value)) throw invalid();
    let parsed;
    try { parsed = new URL(value); } catch { throw invalid(); }
    if (value !== parsed.origin) throw invalid();
  }
  return new Set(values);
}

function localOrigin(req, access) {
  const hosts = req.headersDistinct.host;
  if (hosts?.length !== 1) return null;
  const host = hosts[0].toLowerCase(), port = req.socket.localPort;
  if (access && host === sessionHost(port)) return `http://${host}`;
  const match = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(host);
  return match && Number(match[1] ?? 80) === port ? new URL(`http://${host}`).origin : null;
}

export function createSecurity({policy, access, corsOrigins = [], requestsPerMinute, pageScript, onAuthenticated} = {}) {
  const allowed = origins(corsOrigins);
  const admit = policy?.admit ?? (requestsPerMinute === undefined ? unrestricted : createQuota(requestsPerMinute));

  function headers(res) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (allowed.size) res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  }

  function authorize(req, res, path, http, trace) {
    const h = req.headersDistinct, origin = h.origin?.[0];
    const target = !policy && localOrigin(req, access);
    if ((!policy && !target) || h.origin?.length > 1) throw denied();
    const foreign = origin !== undefined && !(policy ? policy.sameOrigin(origin) : origin === target);
    const upgrade = h.upgrade !== undefined;
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (origin === undefined && (unsafe && (h.cookie || h['sec-fetch-site'] || (access && path === endpoint)) ||
        upgrade && (h.cookie || policy))) throw denied();

    const requestedMethod = h['access-control-request-method'], requestedHeaders = h['access-control-request-headers'];
    const preflight = foreign && req.method === 'OPTIONS';
    if ((!preflight && (requestedMethod || requestedHeaders)) || h['access-control-request-private-network']) throw denied();
    if (foreign) {
      const mode = h['sec-fetch-mode'];
      if (!http || !allowed.has(origin) || privatePaths.has(path) || (pageScript && path === '/app.js') || path.startsWith('/_hum/') || upgrade ||
          h.cookie || h['x-hum-session'] || (mode && (mode.length !== 1 || mode[0] !== 'cors')) ||
          /\btext\/event-stream\b/i.test(req.headers.accept ?? '')) throw denied();
      if (preflight) {
        if (requestedMethod?.length !== 1 || !methods.has(requestedMethod[0]) || h.authorization ||
            (requestedHeaders && (requestedHeaders.length !== 1 || !requestedHeaders[0].split(',').every(
              field => /^(?:authorization|content-type)$/i.test(field.trim()))))) throw denied();
      } else if (!methods.has(req.method)) throw denied();
    }

    // Only the provider's top-level redirect may arrive from another site
    // without Origin. The access layer still consumes a browser-bound state.
    const mode = h['sec-fetch-mode'];
    const callback = http && access?.callback && path === callbackEndpoint && req.method === 'GET' &&
      !upgrade && origin === undefined && (!mode || mode.length === 1 && mode[0] === 'navigate');
    if (access?.callback && path === callbackEndpoint && !callback) throw denied();
    const user = policy ? policy.authenticate(req, foreign ? origin : undefined, callback) :
      permittedSite(h['sec-fetch-site'], foreign, callback) ? '' : null;
    // The empty transport ID is never a valid account, including one named 'local'.
    if (user === null) throw denied();
    if (policy) onAuthenticated?.(req, res, trace);
    if (foreign) {
      if (preflight) requestType(req); // Same empty-body and target checks as ordinary HTTP OPTIONS.
      res.setHeader('Access-Control-Allow-Origin', origin);
      if (preflight) {
        const retry = admit(user);
        if (retry) {
          res.setHeader('Retry-After', retry);
          throw error(429, 'Too many requests. Try again later.');
        }
        res.setHeader('Access-Control-Allow-Methods', requestedMethod[0]);
        if (requestedHeaders) res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.writeHead(204).end();
        return null;
      }
      res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-ID, Server-Timing');
    }
    return user;
  }

  return {authorize, headers, admit};
}
