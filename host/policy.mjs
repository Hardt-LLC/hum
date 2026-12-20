import { timingSafeEqual } from 'node:crypto';

const windowMs = 60_000, maxUsers = 4096;
const hexKey = /^[0-9a-f]{64}$/;
export const principal = /^[A-Za-z0-9_.@+-]{1,128}$/;
const invalid = () => new Error('Invalid proxy policy configuration.');

// Missing fetch metadata is valid for native clients; if supplied, it must
// agree with the origin decision made from Host and Origin, not Forwarded.
export function permittedSite(site, foreign, callback = false) {
  return !site || site.length === 1 && ((callback && site[0] === 'cross-site') ||
    (foreign ? /^(same-site|cross-site)$/ : /^(same-origin|same-site|none)$/).test(site[0]));
}

export function createPolicy({ origin, secret, requestsPerMinute = 240 }) {
  if (typeof origin !== 'string' || typeof secret !== 'string' || !hexKey.test(secret)) throw invalid();
  let url;
  try { url = new URL(origin); }
  catch { throw invalid(); } // URL parse errors can include their input.
  const host = url.host, explicitHost = url.port ? host : `${host}:443`;
  const canonicalOrigin = url.origin, explicitOrigin = `https://${explicitHost}`;
  if (url.protocol !== 'https:' || !/^(?:[a-z0-9_.-]+|\[[0-9a-f:]+\])$/.test(url.hostname) ||
      (origin !== canonicalOrigin && origin !== explicitOrigin)) throw invalid();
  const key = Buffer.from(secret, 'hex');
  const sameOrigin = value => value === canonicalOrigin || value === explicitOrigin;

  function authenticate(req, corsOrigin, callback) {
    const h = req.headersDistinct;
    if (h.host?.length !== 1 || (h.host[0] !== host && h.host[0] !== explicitHost)) return null;
    const foreign = h.origin !== undefined && !sameOrigin(h.origin[0]);
    if (h.origin === undefined ? !['GET', 'HEAD', 'OPTIONS'].includes(req.method) :
        h.origin.length !== 1 || (foreign && h.origin[0] !== corsOrigin)) return null;
    if (!permittedSite(h['sec-fetch-site'], foreign, callback)) return null;
    const user = h['x-hum-user'], token = h['x-hum-proxy'];
    if (user?.length !== 1 || !principal.test(user[0]) || token?.length !== 1 || !hexKey.test(token[0])) return null;
    return timingSafeEqual(key, Buffer.from(token[0], 'hex')) ? user[0] : null;
  }

  return { origin: canonicalOrigin, authenticate, sameOrigin, admit: createQuota(requestsPerMinute) };
}

export function createQuota(requestsPerMinute) {
  if (!Number.isSafeInteger(requestsPerMinute) || requestsPerMinute < 1) throw new RangeError('Invalid request quota.');
  const windows = new Map();
  // First-request windows remain in deadline order: renewal reinserts at the
  // end. At capacity we need to examine at most one other user's deadline.
  return function admit(user) {
    const now = performance.now();
    const entry = windows.get(user);
    if (entry && now < entry.until) {
      if (entry.used >= requestsPerMinute) return Math.ceil((entry.until - now) / 1000);
      entry.used++;
      return 0;
    }
    if (entry) windows.delete(user);
    else if (windows.size === maxUsers) {
      const [oldest, { until }] = windows.entries().next().value;
      if (now < until) return Math.ceil((until - now) / 1000);
      windows.delete(oldest);
    }
    windows.set(user, { used: 1, until: now + windowMs });
    return 0;
  };
}
