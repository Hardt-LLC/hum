import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { error } from './worker.mjs';

const unavailable = () => Object.assign(error(503, 'Redis is unavailable.'), {code:'HUM_REDIS_UNAVAILABLE'});
const digest = value => createHash('sha256').update(value).digest('hex');

// Only the server can mint IDs. Never use a raw cookie, verifier or access key as a Redis key.
// The record has its own TTL. Sorted sets are indexes for quota checks, not proof of access.
const put = `
local all, key, old = KEYS[1], KEYS[2], KEYS[3]
local user, ttl = ARGV[1], tonumber(ARGV[2])
local own = all .. ':user:' .. user
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local prior = old and redis.call('GET', old)
if old and not prior and ARGV[6] == 'required' then return 401 end
local oldUser = prior and (cjson.decode(prior).user or '')
redis.call('ZREMRANGEBYSCORE', all, '-inf', now)
redis.call('ZREMRANGEBYSCORE', own, '-inf', now)
if redis.call('ZCARD', own) - (oldUser == user and 1 or 0) >= tonumber(ARGV[4]) then return 429 end
if not prior and redis.call('ZCARD', all) >= tonumber(ARGV[5]) then return 503 end
if prior then
  redis.call('DEL', old)
  redis.call('ZREM', all, old)
  redis.call('ZREM', all .. ':user:' .. oldUser, old)
end
redis.call('SET', key, ARGV[3], 'PX', ttl)
for _, index in ipairs({all, own}) do
  redis.call('ZADD', index, now + ttl, key)
  redis.call('EXPIRE', index, 86401)
end
return 200`;
const remove = `
local previous = redis.call('GETDEL', KEYS[2])
if not previous then return 0 end
redis.call('ZREM', KEYS[1], KEYS[2])
redis.call('ZREM', KEYS[1] .. ':user:' .. (cjson.decode(previous).user or ''), KEYS[2])
return 1`;

// A ticket stays protected while its consumer acquires the SQL row. A crashed
// owner eventually loses the lease; SQL attempt numbers fence stale work.
const acquire = `
if redis.call('EXISTS', KEYS[2]) ~= 0 then return nil end
local waiting = redis.call('LLEN', KEYS[1]) ~= 0
if (waiting and ARGV[1] == 'producer') or (not waiting and ARGV[1] == 'consumer') then return nil end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
if waiting then return redis.call('LPOP', KEYS[1]) end
return ''`;
const complete = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if ARGV[2] ~= '' then redis.call('RPUSH', KEYS[1], ARGV[2]) end
return redis.call('DEL', KEYS[2])`;

function connection(value) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const local = host.toLowerCase() === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!host || /[%/\\\s]/.test(host) || /[\x00-\x20\x7f?#]/.test(value) || url.port === '0' || !/^(?:\/\d{0,4})?$/.test(url.pathname) ||
      !(url.protocol === 'rediss:' || local && url.protocol === 'redis:')) throw unavailable();
  return {host, port: Number(url.port || 6379), db: Number(url.pathname.slice(1)),
    username: decodeURIComponent(url.username) || undefined, password: decodeURIComponent(url.password) || undefined,
    tls: url.protocol === 'rediss:' ? {rejectUnauthorized: true, servername: isIP(host) ? undefined : host} : undefined};
}

export function createRedis(value, namespace) {
  let options;
  try {
    if (typeof namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(namespace)) throw unavailable();
    options = connection(value);
  } catch { throw new TypeError('Invalid Hum Redis configuration.'); }
  const prefix = `hum:${namespace}:`, queue = prefix + 'jobs';
  const timeout = 3000;
  let client, lost, up = false, closed = false;
  // A late command rejection or socket event belongs to its own connection,
  // never to a replacement. Report each established connection loss only once.
  function drop(connection) {
    if (connection !== client) return;
    client = undefined;
    const notify = up && !closed ? lost : undefined;
    lost = undefined; up = false;
    connection.disconnect();
    notify?.();
  }
  async function command(name, ...args) {
    if (!up) throw unavailable();
    const connection = client;
    try {
      const value = await connection[name](...args);
      if (connection !== client) throw unavailable();
      return value;
    } catch { drop(connection); throw unavailable(); }
  }
  async function ping(connection) {
    if (await connection.ping() !== 'PONG' || connection !== client) throw unavailable();
  }
  return {
    get available() { return up && client.status === 'ready'; },
    async connect(onClose) {
      let connection, timer;
      try {
        const {Redis} = await import('ioredis');
        if (closed || client) throw unavailable();
        connection = client = new Redis({...options, lazyConnect:true, enableOfflineQueue:false, retryStrategy:null,
          autoResendUnfulfilledCommands:false, maxRetriesPerRequest:0, connectTimeout:timeout, commandTimeout:timeout});
        const disconnect = () => drop(connection);
        connection.on('error', disconnect).once('close', disconnect);
        // Bound the entire handshake, including AUTH, SELECT and loading checks.
        await Promise.race([connection.connect().then(() => ping(connection)), new Promise((_, reject) => {
          timer = setTimeout(() => reject(unavailable()), timeout).unref();
        })]);
        if (connection !== client) throw unavailable();
        lost = onClose; up = true;
      } catch { if (connection) drop(connection); throw unavailable(); }
      finally { clearTimeout(timer); }
    },
    async check() {
      if (!up) return false;
      const connection = client;
      try { await ping(connection); return true; }
      catch { drop(connection); return false; }
    },
    close() { closed = true; if (client) drop(client); },
    records(scope, total, perUser = total) {
      const index = prefix + digest(scope);
      const key = id => index + ':id:' + digest(id);
      return {
        async get(id) {
          if (!id) return;
          const value = await command('get', key(id));
          if (value !== null) return JSON.parse(value);
        },
        async put(id, value, ttl, previous, required = true) {
          // Redis checks ACLs on every declared key, including an empty string.
          const keys = [index, key(id)];
          if (previous) keys.push(key(previous));
          const code = await command('eval', put, keys.length, ...keys,
            value.user ?? '', Math.floor(ttl), JSON.stringify(value), perUser, total, required ? 'required' : 'optional');
          if (code === 401) throw error(401, 'Session expired.');
          if (code === 429 && value.user) throw error(429, 'Too many sessions for this account.');
          if (code !== 200) throw error(503, 'Session limit reached.');
        },
        async remove(id) { return !!id && await command('eval', remove, 2, index, key(id)) === 1; },
      };
    },
    async claim(role = 'both', frameTimeoutMs) {
      const owner = randomUUID(), lease = queue + ':lease';
      // SQL begin, handler and finish each have a frame deadline. Include
      // the two Redis round trips; the writer queue wait precedes acquisition.
      const ticket = await command('eval', acquire, 2, queue, lease, role, owner, 3 * frameTimeoutMs + 6000);
      if (ticket === null) return;
      return {ticket, async finish(next = '') {
        if (await command('eval', complete, 2, queue, lease, owner, next) !== 1) throw unavailable();
      }};
    },
  };
}
