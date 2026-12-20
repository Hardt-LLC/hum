import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { error } from './worker.mjs';

const binary = 'application/octet-stream', pngType = 'image/png';
const invalid = () => error(503, 'HUM_S3 requires a private JSON configuration file with a valid endpoint, bucket, region and credentials.');
const unavailable = () => error(503, 'Upload storage is unavailable.');
const missing = () => error(404, 'File not found.');
const fields = new Set(['endpoint', 'bucket', 'region', 'accessKeyId', 'secretAccessKey', 'sessionToken']);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

function configuration(path) {
  let fd;
  try {
    if (!isAbsolute(path)) throw invalid();
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd, {bigint:true});
    if (!stat.isFile() || stat.nlink !== 1n || ![0o400n, 0o600n].includes(stat.mode & 0o777n) || stat.size > 16384n) throw invalid();
    // macOS ACLs may grant read access independently of POSIX mode bits.
    if (process.platform === 'darwin' && execFileSync('/bin/ls', ['-ldne', path], {encoding:'utf8', stdio:['ignore','pipe','ignore']}).trimEnd().includes('\n')) throw invalid();
    const text = Buffer.allocUnsafe(Number(stat.size));
    if (readSync(fd, text, 0, text.length, 0) !== text.length) throw invalid();
    const config = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(text));
    const {endpoint, bucket, region, accessKeyId, secretAccessKey, sessionToken} = config;
    const url = new URL(endpoint), host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    const local = host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
    if ((endpoint !== url.origin && endpoint !== url.origin + '/') || url.port === '0' ||
        !(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
        !(isIP(host) || (host.length <= 253 && host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))) ||
        !matches(bucket, /^(?=.{3,63}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/) || /\.\.|\.-|-\./.test(bucket) || isIP(bucket) ||
        !matches(region, /^[a-z0-9][a-z0-9-]{0,62}$/) || !matches(accessKeyId, /^[A-Za-z0-9_.-]{1,128}$/) ||
        !matches(secretAccessKey, /^[\x21-\x7e]{1,256}$/) || (sessionToken !== undefined && !matches(sessionToken, /^[\x21-\x7e]{1,8192}$/)) ||
        Object.keys(config).some(key => !fields.has(key))) throw invalid();
    return {url, bucket, region, credentials:{accessKeyId, secretAccessKey, sessionToken}, stat};
  } catch { throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function createS3(path, fileLimit) {
  const {url, bucket, region, credentials, stat} = configuration(path);
  let sign;
  try { ({sign} = createRequire(import.meta.url)('aws4')); }
  catch { throw error(503, 'Install the S3 adapter with ./hum add s3.'); }
  const request = url.protocol === 'https:' ? https : http;
  async function object(method, id, body, png = false) {
    if (!matches(id, /^[a-f0-9]{32}$/)) throw missing();
    const writing = method === 'PUT', path = `/${bucket}/hum/${id}`;
    const headers = writing ? {'Content-Type':png ? pngType : binary, 'If-None-Match':'*'} : {};
    // The sole destination is the operator's origin. No redirects, environment
    // proxy, ambient AWS credentials, retries, or client-controlled S3 headers.
    let response;
    try {
      const signed = sign({host:url.host, path, method, headers, service:'s3', region, body}, credentials);
      response = await new Promise((resolve, reject) => {
        const req = request(url, {path, method, headers:signed.headers, agent:false, rejectUnauthorized:true,
          signal:AbortSignal.timeout(5000), maxHeaderSize:16384}, resolve);
        // A 101 transfers the socket instead of delivering a normal response.
        req.once('upgrade', (_, socket) => { socket.destroy(); reject(unavailable()); });
        req.once('error', reject).end(body);
      });
      if (writing && [409, 412].includes(response.statusCode)) throw error(409, 'Upload ID is already in use.');
      // S3 may return 403 for an absent key when ListBucket is not granted.
      if (!writing && [403, 404].includes(response.statusCode)) throw missing();
      if (response.statusCode !== 200) throw unavailable();
      // A generic 200 (from a proxy or a wrong endpoint) is not PutObject's
      // acknowledgment. ETags are opaque; they need not be MD5 digests.
      if (writing && !matches(response.headers.etag, /^"[\x21\x23-\x7e]{1,256}"$/)) throw unavailable();
      const length = response.headers['content-length'];
      if (response.headers['content-encoding'] || response.headers['content-range'] || (!writing && !matches(length, /^\d+$/))) throw unavailable();
      const size = Number(length ?? 0);
      if (size > (writing ? 0 : fileLimit)) throw unavailable();
      if (!writing && (response.headersDistinct['content-type']?.length !== 1 || ![binary, pngType].includes(response.headers['content-type']))) throw missing();
      if (!writing && png && response.headers['content-type'] !== pngType) throw missing();
      let data, used = 0;
      for await (const chunk of response) {
        if (method !== 'GET' || used + chunk.length > size) throw unavailable();
        if (chunk.length === size) data = chunk;
        else { data ??= Buffer.allocUnsafe(size); chunk.copy(data, used); }
        used += chunk.length;
      }
      if (method === 'GET' && used !== size) throw unavailable();
      if (!writing) return {size, data:data ?? (method === 'GET' ? Buffer.alloc(0) : undefined)};
    } catch (e) { throw e.status ? e : unavailable(); }
    finally { response?.destroy(); }
  }
  return {
    configStat:stat,
    put: (id, data, png) => object('PUT', id, data, png),
    get: (id, head, inline) => object(head && !inline ? 'HEAD' : 'GET', id, undefined, inline),
  };
}
