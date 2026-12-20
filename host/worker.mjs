import { spawn } from 'node:child_process';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const kinds = new Set(['click', 'input', 'change', 'submit']);
const bodyLimit = 65536, frameLimit = 2 * 1024 * 1024;
export const error = (status, message) => Object.assign(new Error(message), { status });
const isRevision = s => typeof s === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(s) && Number(s) <= 0xffffffff;
const isField = s => typeof s === 'string' && s.isWellFormed() && !s.includes('\0');
const field = s => s.replaceAll('%', '%25').replaceAll('\t', '%09').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

export async function eventLine(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw error(415, 'Expected application/json.');
  const tooLarge = () => error(413, 'Event exceeds 65536 bytes.');
  if (Number(req.headers['content-length']) > bodyLimit) throw tooLarge();
  const chunks = [];
  let size = 0;
  // Keep the socket writable so a chunked, oversized body also gets a 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw tooLarge();
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(utf8.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size))); }
  catch { throw error(400, 'Expected UTF-8 JSON.'); }
  const { revision, slot, kind, fields } = data ?? {};
  if (!isRevision(revision) || !Number.isInteger(slot) || slot < 0 || slot > 0xffffffff || !kinds.has(kind) ||
      !Array.isArray(fields) || fields.length > 64) throw error(400, 'Invalid event.');
  const parts = [revision, slot, kind];
  for (const pair of fields) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isField)) throw error(400, 'Invalid field pair.');
    parts.push(field(pair[0]), field(pair[1]));
  }
  return parts.join('\t') + '\n';
}

function decodeFrame(bytes) {
  const line = utf8.decode(bytes);
  const match = /^(ok|stale)\t([0-9]{1,10})\t/.exec(line);
  if (!match || !isRevision(match[2])) throw new Error('Invalid worker frame header.');
  const html = line.slice(match[0].length);
  if (/[\0\t\r\n]/.test(html)) throw new Error('Invalid worker fragment.');
  return { status: match[1], revision: match[2], html };
}

// Exactly one expected reply; an unsolicited byte, truncated frame, or timeout
// retires the session rather than risking delivery to the wrong request.
export class Worker {
  constructor({command, args, idleTimeoutMs, frameTimeoutMs, env, quiet}) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.frameTimeoutMs = frameTimeoutMs;
    // The runtime image uses an absolute executable path. No deployment
    // environment, inherited credentials or user-controlled stderr in logs.
    this.child = spawn(command, args, {
      env,
      stdio: ['pipe', 'pipe', quiet ? 'ignore' : 'inherit'],
    });
    const failed = () => this.stop(error(502, 'Worker connection closed.'));
    this.child.on('error', failed);
    this.child.stdin.on('error', failed);
    this.child.stdout.on('error', failed).once('end', failed).on('data', chunk => this.receive(chunk));
    this.closed = new Promise(resolve => this.child.once('close', () => {
      failed();
      clearTimeout(this.timer);
      resolve();
    }));
  }

  async firstFrame() {
    const frame = await this.exchange();
    if (frame.status !== 'ok' || frame.revision !== '0') {
      this.stop();
      throw error(502, 'Invalid initial worker frame.');
    }
    return frame.html;
  }

  exchange(line) {
    if (this.stopped) throw error(410, 'Session expired. Reload the page.');
    clearTimeout(this.timer);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject, chunks: [], size: 0 };
      this.timer = setTimeout(() => this.stop(error(504, 'Worker response timed out.')), this.frameTimeoutMs).unref();
      if (line !== undefined) this.child.stdin.write(line);
    });
  }

  receive(chunk) {
    if (this.stopped) return;
    const p = this.pending;
    const end = chunk.indexOf(10);
    if (!p || (p.size += chunk.length) > frameLimit || (end !== -1 && end !== chunk.length - 1))
      return this.stop(error(502, 'Unexpected or oversized worker frame.'));
    if (end === -1) { p.chunks.push(chunk); return; }
    const tail = chunk.subarray(0, end);
    let frame;
    try {
      if (p.chunks.length) {
        p.chunks.push(tail);
        frame = decodeFrame(Buffer.concat(p.chunks, p.size - 1));
      } else frame = decodeFrame(tail);
    } catch { return this.stop(error(502, 'Malformed worker frame.')); }
    this.pending = null;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), this.idleTimeoutMs).unref();
    p.resolve(frame);
  }

  stop(reason = error(410, 'Session expired. Reload the page.')) {
    if (this.stopped) return;
    this.stopped = true;
    this.pending?.reject(reason);
    this.pending = null;
    clearTimeout(this.timer);
    this.child.stdin.end(); // Native apps, including those behind docker -i, exit on EOF.
    this.timer = setTimeout(() => this.child.kill('SIGKILL'), 1000).unref();
  }
}

