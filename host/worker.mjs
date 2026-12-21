import { spawn } from 'node:child_process';
import { decodeFrame, encodeEvent, frameLimit } from '../web/wire.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const bodyLimit = 65536;
const httpGreeting = Buffer.from('http\t1');
const sessionGreeting = Buffer.from('http\t1\tsession');
const storedGreeting = Buffer.from('http\t2');
const tracedGreeting = Buffer.from('http\t1\tsession\ttrace');
const tracedStore = Buffer.from('http\t2\ttrace');
const sqlGreeting = Buffer.from('http\t3\t');
const jobGreeting = Buffer.from('http\t4\t');
const ticketGreeting = Buffer.from('http\t5\t');
const roleSuffix = Buffer.from('\troles');
const rolePrefix = Buffer.from('roles\t');
const sqlPrefix = Buffer.from('SQL\t');
const grouped = process.platform !== 'win32';
// The local Docker CLI needs its own configuration, not the general host environment.
export const devEnv = () => Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_HOST',
  'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK'].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
export const error = (status, message) => Object.assign(new Error(message), { status });

export async function readBody(req) {
  const tooLarge = () => error(413, 'Body exceeds 65536 bytes.');
  if (Number(req.headers['content-length']) > bodyLimit) throw tooLarge();
  if (!req.headers['transfer-encoding'] && !Number(req.headers['content-length'])) return '';
  let bytes;
  // After HTTP admission a small body is often fully buffered. Only drain
  // it synchronously when the parser has seen the end of this message.
  if (req.complete) {
    if (req.readableLength > bodyLimit) throw tooLarge();
    bytes = req.read();
    if (!bytes) return '';
  } else {
    const chunks = [];
    let size = 0;
    // Keep the socket writable so a chunked, oversized body also gets a 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > bodyLimit) throw tooLarge();
      chunks.push(chunk);
    }
    if (!size) return '';
    bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  }
  let text;
  try { text = utf8.decode(bytes); }
  catch { throw error(400, 'Expected a UTF-8 body.'); }
  if (text.includes('\0')) throw error(400, 'Unexpected NUL in body.');
  return text;
}

export async function eventLine(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw error(415, 'Expected application/json.');
  const text = await readBody(req);
  let data;
  try { data = JSON.parse(text); }
  catch { throw error(400, 'Expected UTF-8 JSON.'); }
  const line = encodeEvent(data);
  if (line === null) throw error(400, 'Invalid event.');
  return line;
}

// Exactly one expected reply; an unsolicited byte, truncated frame, or timeout
// retires the session rather than risking delivery to the wrong request.
export class Worker {
  constructor({command, args = [], idleTimeoutMs = 15 * 60_000, frameTimeoutMs = 30_000, env = devEnv(), quiet = true}) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.frameTimeoutMs = frameTimeoutMs;
    // The runtime image uses an absolute executable path. No deployment
    // environment, inherited credentials or user-controlled stderr in logs.
    this.child = spawn(command, args, {
      env, detached: grouped,
      stdio: ['pipe', 'pipe', quiet ? 'ignore' : 'inherit'],
    });
    const failed = () => this.stop(error(502, 'Worker connection closed.'));
    this.child.on('error', failed);
    if (grouped) this.child.once('exit', () => this.signal('SIGKILL')); // Retire descendants; let stdout deliver its final bytes.
    this.child.stdin.on('error', failed);
    this.child.stdout.on('error', failed).once('end', failed).on('data', chunk => this.receive(chunk));
    this.closed = new Promise(resolve => this.child.once('close', () => {
      failed();
      clearTimeout(this.timer);
      resolve();
    }));
  }

  async startup() {
    const frame = await this.exchange(undefined, bytes => {
      const prefix = bytes.subarray(0, sqlGreeting.length);
      this.jobs = prefix.equals(ticketGreeting) ? 'tickets' : prefix.equals(jobGreeting) ? 'local' : undefined;
      if (this.jobs || prefix.equals(sqlGreeting)) {
        let list = bytes.subarray(sqlGreeting.length);
        this.roles = list.subarray(0, rolePrefix.length).equals(rolePrefix);
        if (this.roles) list = list.subarray(rolePrefix.length);
        if (list.length > bodyLimit) throw new Error('Oversized migration list.');
        this.migrations = JSON.parse(utf8.decode(list));
        if (!Array.isArray(this.migrations)) throw new Error('Invalid migration list.');
      } else if (bytes.subarray(-roleSuffix.length).equals(roleSuffix)) {
        const base = bytes.subarray(0, -roleSuffix.length);
        if (base.equals(tracedGreeting) || base.equals(tracedStore)) {
          this.roles = true;
          bytes = base;
        }
      }
      this.stored = bytes.equals(storedGreeting) || bytes.equals(tracedStore);
      this.traced = this.migrations !== undefined || bytes.equals(tracedGreeting) || bytes.equals(tracedStore);
      this.sessionField = this.traced || this.stored || bytes.equals(sessionGreeting);
      if (!this.sessionField && !bytes.equals(httpGreeting)) return decodeFrame(bytes);
      this.idleTimeoutMs = 0; // One stateful application, not an idle document session.
      return 'http';
    });
    if (frame === 'http') return frame;
    if (frame.status !== 'ok' || frame.revision !== '0') {
      this.stop();
      throw error(502, 'Invalid initial worker frame.');
    }
    return frame;
  }

  sameProtocol(other) {
    return this.stored === other.stored && this.traced === other.traced && this.sessionField === other.sessionField &&
      this.roles === other.roles && this.jobs === other.jobs && JSON.stringify(this.migrations) === JSON.stringify(other.migrations);
  }

  async probe() {
    const first = await this.startup();
    if (first === 'http') return 'http';
    // A live document must reject an empty event without updating the page.
    const frame = await this.exchange('\n');
    if (frame.status !== 'stale' || frame.revision !== '0' || frame.html !== first.html)
      throw error(502, 'Worker failed the startup probe.');
    return 'live';
  }

  async firstFrame() {
    const frame = await this.startup();
    if (frame === 'http') {
      this.stop();
      throw error(502, 'Expected a live document, not an HTTP application.');
    }
    return frame.html;
  }

  exchange(line, decode = decodeFrame, sql) {
    if (this.stopped) throw error(410, 'Session expired. Reload the page.');
    clearTimeout(this.timer);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject, decode, sql, chunks: null, size: 0 };
      this.timer = setTimeout(() => this.stop(error(504, 'Worker response timed out.')), this.frameTimeoutMs).unref();
      if (line !== undefined) this.child.stdin.write(line);
    });
  }

  receive(chunk) {
    if (this.stopped) return;
    const p = this.pending;
    const end = chunk.indexOf(10);
    if (!p || p.querying || (p.size += chunk.length) > frameLimit || (end !== -1 && end !== chunk.length - 1))
      return this.stop(error(502, 'Unexpected or oversized worker frame.'));
    if (end === -1) { (p.chunks ??= []).push(chunk); return; }
    const tail = chunk.subarray(0, end);
    let frame;
    try {
      let bytes = tail;
      if (p.chunks) {
        p.chunks.push(tail);
        bytes = Buffer.concat(p.chunks, p.size - 1);
      }
      // A query and its result belong to this one pending request. The
      // original deadline covers all queries, not a new timeout per query.
      if (p.sql && bytes[0] === sqlPrefix[0] && bytes.subarray(0, sqlPrefix.length).equals(sqlPrefix)) {
        if (bytes.length > bodyLimit + sqlPrefix.length || bytes.includes(13)) throw new Error('Invalid SQL request.');
        p.querying = true;
        p.size = 0;
        p.chunks = null;
        p.sql(utf8.decode(bytes.subarray(sqlPrefix.length))).then(result => {
          if (this.pending !== p) return;
          p.querying = false;
          this.child.stdin.write(result + '\n');
        }, cause => this.stop(cause));
        return;
      }
      frame = p.decode(bytes);
    } catch { return this.stop(error(502, 'Malformed worker frame.')); }
    this.pending = null;
    clearTimeout(this.timer);
    if (this.idleTimeoutMs) this.timer = setTimeout(() => this.stop(), this.idleTimeoutMs).unref();
    p.resolve(frame);
  }

  signal(name) {
    if (!this.child.pid) return;
    if (!grouped) { this.child.kill(name); return; }
    // A command wrapper can exit while its descendants still hold the pipes.
    try { process.kill(-this.child.pid, name); }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
  }

  stop(reason = error(410, 'Session expired. Reload the page.')) {
    if (this.stopped) return;
    this.stopped = true;
    this.pending?.reject(reason);
    this.pending = null;
    clearTimeout(this.timer);
    this.child.stdin.end(); // Native apps, including those behind docker -i, exit on EOF.
    this.timer = setTimeout(() => {
      this.signal('SIGTERM'); // Also gives an attached container client time to forward the signal.
      this.timer = setTimeout(() => this.signal('SIGKILL'), 1000).unref();
    }, 1000).unref();
  }
}

