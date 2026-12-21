import { hash, randomBytes } from 'node:crypto';
import { closeSync, constants as fs, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { crc32, inflate } from 'node:zlib';
import { error } from './worker.mjs';
import { createS3 } from './s3.mjs';

const binary = 'application/octet-stream', multipart = 'multipart/form-data';
const fileLimit = 1024 * 1024, headerLimit = 4096, boundaryLimit = 70;
const spoolLimit = 64 * fileLimit, objectLimit = 1024;
const readFlags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK;
const types = new Map(Object.entries({'.txt': 'text/plain; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2'}));
const notFound = () => error(404, 'File not found.');
const tooLarge = () => error(413, 'Uploaded file is too large.');
const malformed = () => error(400, 'Expected one multipart file named file.');
const same = (a, b) => a.ino === b.ino && a.dev === b.dev;
const big = {bigint: true};
const regular = stat => stat.isFile() && stat.nlink === 1n;

function root(path) {
  if (path === undefined) return;
  if (typeof path !== 'string' || !path) throw new Error('Expected a file service directory.');
  const absolute = resolve(path), stat = lstatSync(absolute, big);
  if (!stat.isDirectory()) throw new Error('Expected a directory, not a link.');
  return {path: realpathSync.native(absolute), stat};
}
function contains(parent, child) {
  const rest = relative(parent, child);
  return rest !== '..' && !rest.startsWith('..' + sep) && resolve(parent, rest) === child;
}
function entries(path, visit) {
  const directory = opendirSync(path);
  try {
    for (let entry; (entry = directory.readSync()) !== null;) visit(entry);
  } finally { directory.closeSync(); }
}

// Snapshot only operator-selected regular files. URL strings are literal map
// keys, never decoded, joined, or passed to the filesystem on a request.
function staticFiles(directory, mail, guard) {
  const assets = new Map();
  let count = 0, total = 0;
  function walk(dir, prefix, depth) {
    if (depth > 16) throw new Error('Static directory tree is too deep.');
    entries(dir, entry => {
      if (++count > 4096) throw new Error('Too many static directory entries.');
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(entry.name) || /[\r\n]/.test(entry.name)) return;
      const path = join(dir, entry.name), key = prefix + '/' + entry.name;
      const listed = lstatSync(path, big);
      if (listed.isSymbolicLink() || realpathSync.native(path) !== path) return;
      if (mail && same(listed, mail.stat)) throw new Error('HUM_MAIL_DIR cannot appear inside static assets.');
      guard?.(listed);
      if (listed.isDirectory()) return walk(path, key, depth + 1);
      if (!regular(listed)) return;
      const fd = openSync(path, readFlags);
      try {
        const stat = fstatSync(fd, big);
        if (!regular(stat) || !same(stat, listed)) throw new Error('Static directory changed during startup.');
        if (stat.size > 8 * fileLimit || (total += Number(stat.size)) > 32 * fileLimit) throw new Error('Static files exceed snapshot limits.');
        const data = Buffer.allocUnsafe(Number(stat.size));
        for (let used = 0; used < data.length;) {
          const n = readSync(fd, data, used, data.length - used, null);
          if (!n) throw new Error('Static file changed during startup.');
          used += n;
        }
        assets.set(key, {data, type: types.get(extname(entry.name).toLowerCase()) ?? binary});
      } finally { closeSync(fd); }
    });
  }
  if (directory) {
    if (mail && same(directory.stat, mail.stat)) throw new Error('HUM_MAIL_DIR cannot be the static directory.');
    walk(directory.path, '/static', 0);
  }
  return assets;
}

async function collect(req, limit, enabled) {
  const declared = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);
  if (declared > limit) throw tooLarge();
  let data, size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    if (!chunk.length) continue;
    const offset = size;
    size += chunk.length;
    if (size > limit) throw tooLarge();
    if (size > declared) throw error(400, 'Invalid upload length.');
    // A form can still be streaming when the host knows it will return 415.
    // Discard within the normal byte budget so the client can finish writing.
    if (!enabled) continue;
    if (!data) data = chunk;
    else {
      if (offset === data.length) {
        const target = Buffer.allocUnsafe(declared ?? limit);
        data.copy(target); data = target;
      }
      chunk.copy(data, offset);
    }
  }
  if (declared !== undefined && declared !== size) throw error(400, 'Incomplete upload.');
  if (!enabled) throw error(415, 'File uploads are disabled. The operator must configure HUM_UPLOAD_DIR or HUM_S3 before starting the host.');
  return data?.subarray(0, size) ?? Buffer.alloc(0);
}

const utf8 = new TextDecoder('utf-8', {fatal: true});
const boundaryParam = /^multipart\/form-data\s*;\s*boundary\s*=\s*(?:"([\w'()+,.\/:=? -]{1,70})"|([\w'+.\-]{1,70}))\s*$/i;
function boundaryOf(value) {
  const match = boundaryParam.exec(value), boundary = match && (match[1] ?? match[2]);
  if (!boundary || boundary.endsWith(' ')) throw malformed();
  return boundary;
}
function filename(disposition) {
  if (!/^form-data(?=\s*;)/i.test(disposition)) throw malformed();
  const param = /\s*;\s*(name|filename)\s*=\s*"([^"\\]*)"/iy;
  let pos = 9, field, name;
  while (pos < disposition.length) {
    param.lastIndex = pos;
    const m = param.exec(disposition);
    if (!m) throw malformed();
    pos = param.lastIndex;
    if (m[1].toLowerCase() === 'name' && field === undefined) field = m[2];
    else if (m[1].toLowerCase() === 'filename' && name === undefined) name = m[2];
    else throw malformed();
  }
  if (field !== 'file' || !name || name === '.' || name === '..' || /[\x00-\x1f\x7f-\x9f/]/.test(name) || Buffer.byteLength(name) > 255) throw malformed();
  return name;
}
function part(body, boundary) {
  const opening = Buffer.from('--' + boundary + '\r\n');
  if (!body.subarray(0, opening.length).equals(opening)) throw malformed();
  const end = body.subarray(0, opening.length + headerLimit + 4).indexOf('\r\n\r\n', opening.length);
  if (end < 0) throw malformed();
  let headers;
  try { headers = utf8.decode(body.subarray(opening.length, end)); } catch { throw malformed(); }
  let name, contentType;
  for (const line of headers.split('\r\n')) {
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) throw malformed();
    const colon = line.indexOf(':'), key = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim();
    if (colon > 0 && key === 'content-disposition' && name === undefined) name = filename(value);
    else if (colon > 0 && key === 'content-type' && contentType === undefined && value.length <= 127 && /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/.test(value)) contentType = value.toLowerCase();
    else throw malformed();
  }
  if (name === undefined) throw malformed();
  const marker = Buffer.from('\r\n--' + boundary), start = end + 4;
  for (let at = start; (at = body.indexOf(marker, at)) !== -1;) {
    const stop = at;
    at += marker.length;
    const close = body[at] === 45 && body[at + 1] === 45;
    let next = at + (close ? 2 : 0);
    while (body[next] === 32 || body[next] === 9) next++;
    const crlf = body[next] === 13 && body[next + 1] === 10;
    if (!crlf && !(close && next === body.length)) continue; // A boundary-like sequence in the file.
    if (!close || next + (crlf ? 2 : 0) !== body.length) throw malformed();
    return {name, content_type: contentType ?? binary, data: body.subarray(start, stop)};
  }
  throw malformed();
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const decompress = promisify(inflate);
const invalidImage = () => error(422, 'Choose a non-interlaced, 8-bit grayscale or RGB PNG (with or without alpha), at most 2,048 pixels per side, 1,048,576 pixels in total and 1,024 chunks.');

// Keep only pixel data and simple transparency. In particular, never pass
// animation, compressed profiles, text, private chunks or trailing bytes to a browser.
async function raster(data) {
  if (data.length > fileLimit) throw tooLarge();
  if (!data.subarray(0, 8).equals(pngSignature)) throw invalidImage();
  const parts = [];
  let keep, segment = 0, rowBytes, height, color, palette = false, transparency = false, closed = false, ended = false;
  for (let pos = 8, count = 0; pos < data.length;) {
    if (++count > 1024 || pos + 12 > data.length) throw invalidImage();
    const size = data.readUInt32BE(pos), start = pos + 8, end = start + size;
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) throw invalidImage();
    const type = data.toString('latin1', pos + 4, start);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || (count === 1 && type !== 'IHDR')) throw invalidImage();
    if (parts.length && type !== 'IDAT') closed = true;
    let keepChunk = true;
    switch (type) {
      case 'IHDR': {
        if (count !== 1 || size !== 13) throw invalidImage();
        const width = data.readUInt32BE(start); height = data.readUInt32BE(start + 4); color = data[start + 9];
        if (!width || !height || width > 2048 || height > 2048 || width * height > 1048576 || data[start + 8] !== 8 ||
          ![0, 2, 4, 6].includes(color) || data[start + 10] || data[start + 11] || data[start + 12]) throw invalidImage();
        rowBytes = 1 + width * ({0:1, 2:3, 4:2, 6:4}[color]);
        break;
      }
      case 'PLTE':
        if (palette || transparency || parts.length || (color !== 2 && color !== 6) || !size || size > 768 || size % 3) throw invalidImage();
        palette = true; keepChunk = false; break; // Optional suggested palette on truecolor images.
      case 'tRNS':
        if (transparency || parts.length || !((color === 0 && size === 2) || (color === 2 && size === 6))) throw invalidImage();
        for (let i = start; i < end; i += 2) if (data[i] !== 0) throw invalidImage();
        transparency = true; break;
      case 'IDAT':
        if (closed) throw invalidImage();
        parts.push(data.subarray(start, end)); break;
      case 'IEND':
        if (size || end + 4 !== data.length || !parts.length) throw invalidImage();
        ended = true; break;
      default:
        if (type[0] === type[0].toUpperCase() || ['acTL', 'fcTL', 'fdAT'].includes(type)) throw invalidImage();
        keepChunk = false;
    }
    if (!keepChunk) {
      (keep ??= []).push(data.subarray(segment, pos));
      segment = end + 4;
    }
    pos = end + 4;
  }
  if (!ended) throw invalidImage();
  const compressed = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  const length = rowBytes * height;
  let decoded;
  try { decoded = await decompress(compressed, {maxOutputLength:length, info:true}); }
  catch (e) {
    if (['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT', 'ERR_BUFFER_TOO_LARGE', 'ERR_TRAILING_JUNK_AFTER_STREAM_END'].includes(e.code)) throw invalidImage();
    throw e;
  }
  if (decoded.engine.bytesWritten !== compressed.length || decoded.buffer.length !== length) throw invalidImage();
  for (let i = 0; i < length; i += rowBytes) if (decoded.buffer[i] > 4) throw invalidImage();
  if (!keep) return data;
  keep.push(data.subarray(segment));
  return Buffer.concat(keep);
}

function sendBytes(req, res, type, size, data) {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', size);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (type === binary) res.setHeader('Content-Disposition', 'attachment');
  res.writeHead(200).end(req.method === 'HEAD' ? undefined : data);
}

async function verifyInline(data) {
  try { if (await raster(data) !== data) throw notFound(); }
  catch (e) { if (e.status === 422) throw notFound(); throw e; }
}
function sendObject(req, res, inline, size, data) {
  if (inline) {
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  }
  sendBytes(req, res, inline ? 'image/png' : binary, size, data);
}

// Keep the original credential identities across rotations. Also check current
// names when opening a development asset: SQLite sidecars can appear later.
export function assetGuard({keys, identity, accounts, s3}, s3Stat) {
  const paths = [keys, identity, s3].filter(Boolean);
  if (accounts) for (const suffix of ['', '-journal', '-wal', '-shm']) paths.push(accounts + suffix);
  if (!paths.length) return;
  const lookup = path => statSync(path, {bigint:true, throwIfNoEntry:false});
  const original = paths.map(path => path === s3 && s3Stat ? s3Stat : lookup(path)).filter(Boolean);
  return (stat, refresh = false) => {
    const matches = item => item && same(item, stat);
    if (original.some(matches) || refresh && paths.some(path => matches(lookup(path))))
      throw error(503, 'A credential file cannot be a published application asset.');
  };
}

export function readAssetSync(path, guard) {
  if (!guard) return readFileSync(path);
  const fd = openSync(path, fs.O_RDONLY | fs.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, big);
    if (!stat.isFile()) throw error(503, 'Expected a regular application asset.');
    guard(stat, true);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function createFiles({staticDir, uploadDir, s3, mailDir, keys, identity, accounts, css, pageScript}) {
  if (s3 !== undefined && uploadDir !== undefined) throw error(503, 'Choose either HUM_S3 or HUM_UPLOAD_DIR.');
  const remote = s3 === undefined ? null : createS3(s3, fileLimit);
  const assetsRoot = root(staticDir), spool = root(uploadDir), enabled = !!(remote || spool);
  const guard = (assetsRoot || spool || css || pageScript) && assetGuard({keys, identity, accounts, s3}, remote?.configStat);
  if (guard) for (const path of [css, pageScript]) {
    if (!path) continue;
    const asset = statSync(path, {...big, throwIfNoEntry:false});
    if (asset) guard(asset);
    else throw error(503, 'Use existing application assets separate from credential files.');
  }
  if (assetsRoot && spool && (contains(assetsRoot.path, spool.path) || contains(spool.path, assetsRoot.path))) throw new Error('Use separate static and upload directories.');
  const assets = staticFiles(assetsRoot, assetsRoot && root(mailDir), guard), saved = new Map();
  let used = 0;
  const pending = new Set();
  if (spool) {
    let count = 0;
    entries(spool.path, entry => {
      if (++count > 4096) throw new Error('Too many upload directory entries.');
      const match = /^hum-([0-9a-f]{32})\.(blob|png)$/.exec(entry.name);
      if (!match || !entry.isFile()) return;
      const path = join(spool.path, entry.name), stat = lstatSync(path, big);
      guard?.(stat);
      if (!regular(stat)) return;
      if (stat.size > fileLimit || (used += Number(stat.size)) > spoolLimit || saved.size >= objectLimit) throw new Error('Upload store exceeds capacity.');
      if (saved.has(match[1])) throw new Error('Duplicate upload ID.');
      saved.set(match[1], {path, stat, png:match[2] === 'png'});
    });
  }
  async function checkSpool() {
    if (!spool || await realpath(spool.path) !== spool.path || !same(await lstat(spool.path, big), spool.stat)) throw notFound();
  }
  async function download(req, res, id, inline = false) {
    if (remote) {
      const {size, data} = await remote.get(id, req.method === 'HEAD', inline);
      if (inline) await verifyInline(data);
      return sendObject(req, res, inline, size, data);
    }
    const file = saved.get(id);
    if (!file || (inline && !file.png)) throw notFound();
    let handle;
    try {
      await checkSpool();
      handle = await open(file.path, readFlags);
      const stat = await handle.stat(big);
      if (!regular(stat) || !same(stat, file.stat) || stat.size !== file.stat.size) throw notFound();
      const size = Number(stat.size);
      let data;
      if (inline || req.method !== 'HEAD') {
        data = Buffer.allocUnsafe(size);
        for (let used = 0; used < size;) {
          const {bytesRead} = await handle.read(data, used, size - used, null);
          if (!bytesRead) throw notFound();
          used += bytesRead;
        }
      }
      if (inline) {
        // Cache only validation of these exact bytes. A filename, timestamp
        // or matching inode/size is not enough to present a file inline.
        const fingerprint = hash('sha256', data);
        if (file.verified !== fingerprint) {
          await verifyInline(data);
          file.verified = fingerprint;
        }
      }
      sendObject(req, res, inline, size, data);
    } catch (e) {
      if (['ELOOP', 'ENOENT', 'ENOTDIR'].includes(e.code)) throw notFound();
      throw e;
    } finally { await handle?.close(); }
  }
  async function save(upload, png = false) {
    if (!upload) throw error(400, 'Expected a file upload.');
    const id = upload.id, data = png ? await raster(upload.data) : upload.data;
    if (remote) return remote.put(id, data, png);
    await checkSpool();
    if (saved.has(id) || pending.has(id)) throw error(409, 'Upload ID is already in use.');
    if (saved.size + pending.size >= objectLimit || used + data.length > spoolLimit) throw error(507, 'Upload store is full.');
    pending.add(id); used += data.length;
    const path = join(spool.path, 'hum-' + id + (png ? '.png' : '.blob')), staging = join(spool.path, '.hum-' + id + '.part');
    let created = false, committed = false;
    try {
      const handle = await open(staging, 'wx', 0o600);
      created = true;
      let stat;
      try { await handle.writeFile(data); stat = await handle.stat(big); } finally { await handle.close(); }
      // Publish all bytes or none. Unlike rename(), link() cannot replace an existing file.
      await link(staging, path);
      await unlink(staging); created = false;
      saved.set(id, {path, stat, png}); committed = true;
    } finally {
      pending.delete(id);
      if (!committed) used -= data.length;
      if (created) await unlink(staging);
    }
  }
  return {
    handles: type => type === multipart || (enabled && type === binary),
    async read(req, type) {
      const form = type === multipart;
      const boundary = form && enabled && boundaryOf(req.headers['content-type']);
      const body = await collect(req, fileLimit + (form ? headerLimit + 2 * boundaryLimit + 16 : 0), enabled);
      const {name, content_type, data} = boundary ? part(body, boundary) : {name: '', content_type: binary, data: body};
      if (data.length > fileLimit) throw tooLarge();
      const id = randomBytes(16).toString('hex');
      return {body: JSON.stringify({id, name, content_type, size: data.length}), id, data};
    },
    async serve(req, res, path) {
      if (!assetsRoot || !path.startsWith('/static/')) return false;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD'); throw error(405, 'Method not allowed.');
      }
      const asset = assets.get(path);
      if (!asset) throw notFound();
      sendBytes(req, res, asset.type, asset.data.length, asset.data);
      return true;
    },
    save, download,
  };
}
