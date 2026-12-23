import { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { error } from './worker.mjs';

const require = createRequire(import.meta.url);
const subscribers = 32, maxText = 16 * 1024, maxFrames = 64, maxBuffered = 128 * 1024;
const writeTimeout = 2000, heartbeatMs = 15000;
// Charge the SSE data and HTTP chunk envelope, even on a close-delimited response.
function chunk(text) {
  const data = Buffer.from(text);
  return {data, bytes: data.length + data.length.toString(16).length + 4};
}
const greeting = chunk(': connected\n\n'), keepAlive = chunk(': keep-alive\n\n');
const ping = {control: 'ping', data: '', bytes: 2};
const invalid = () => error(500, 'Invalid channel response.');
const unavailable = () => error(503, 'Channels unavailable.');
const deny = () => error(403, 'Channel access denied.');
const sseHeaders = {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'};
const handshakeHeaders = ['X-Request-ID', 'traceparent', 'Server-Timing', 'Cache-Control', 'Referrer-Policy', 'Content-Security-Policy',
  'X-Content-Type-Options', 'X-Frame-Options', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy', 'Permissions-Policy'];

// An auth check can also throw (for example when a credential is revoked).
// A failed check must not interrupt delivery to other authenticated clients.
async function authorized(check) {
  try { return await check() === true; } catch { return false; }
}

function validate(reply) {
  if (!reply || (reply.kind !== 'events' && reply.kind !== 'websocket' && reply.kind !== 'publish') || typeof reply.title !== 'string' ||
      !reply.title.length || reply.title.length > 64 || /[^a-zA-Z0-9_.-]/.test(reply.title)) throw invalid();
  if (reply.kind === 'publish') {
    if (reply.status !== 204 || typeof reply.body !== 'string' || reply.body.length > maxText) throw invalid();
    const bytes = Buffer.byteLength(reply.body);
    if (bytes > maxText) throw invalid();
    return bytes;
  } else if (reply.status !== 200 || reply.body !== '') throw invalid();
}

export function createStreams() {
  const heads = new WeakMap(), pending = new Map(), clients = new Set();
  let closed = false, wss, heartbeat;

  function websocketServer() {
    if (wss) return wss;
    let WebSocketServer;
    try { ({WebSocketServer} = require('ws')); }
    catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err;
      throw error(503, 'Install the optional ws package to use WebSockets.');
    }
    wss = new WebSocketServer({noServer: true, clientTracking: false, perMessageDeflate: false, autoPong: false,
      handleProtocols: () => false, maxPayload: maxText, maxFragments: 128, maxBufferedChunks: 256, closeTimeout: 1000});
    wss.on('wsClientError', (_err, socket) => {
      pending.get(socket).writeHead(400, {'Content-Type': 'text/plain; charset=utf-8'}).end('Invalid WebSocket handshake.');
    });
    // Retain host policy and observability headers. ws alone writes the upgrade fields.
    wss.on('headers', (headers, req) => {
      const res = pending.get(req.socket);
      for (const name of handshakeHeaders) {
        const value = res?.getHeader(name);
        if (value !== undefined) headers.push(`${name}: ${value}`);
      }
    });
    return wss;
  }

  // Keep a real ServerResponse until ws has validated and written the handshake.
  // Ordinary middleware (including authentication failures) can write headers,
  // bodies and statuses exactly as it would for a regular HTTP request.
  function upgrade(req, socket, head, dispatch) {
    const res = new ServerResponse(req);
    socket.on('error', () => socket.destroy());
    try { res.assignSocket(socket); }
    catch (err) {
      // An earlier pipelined response still owns this socket: never interleave them.
      if (err.code !== 'ERR_HTTP_SOCKET_ASSIGNED') throw err;
      socket.destroy();
      return;
    }
    res.shouldKeepAlive = false;
    res.once('finish', () => socket.end(() => socket.destroy()));
    heads.set(res, head);
    pending.set(socket, res);
    socket.once('close', () => pending.delete(socket));
    dispatch(req, res);
  }

  function discard(c) {
    c.stopped = true;
    c.frames.length = 0;
    clearTimeout(c.deadline);
    clearTimeout(c.pongDeadline);
  }
  function drop(c) {
    discard(c);
    if (c.ws) c.ws.terminate(); else c.res.destroy();
  }
  function add(client, transport) {
    client.frames = [];
    client.bytes = 0;
    clients.add(client);
    transport.once('close', () => {
      discard(client);
      clients.delete(client);
      if (!clients.size) { clearInterval(heartbeat); heartbeat = undefined; }
    });
    heartbeat ??= setInterval(() => {
      for (const c of clients) {
        if (!c.ws) enqueue(c, keepAlive);
        else if (!c.pinging) {
          c.pinging = true;
          enqueue(c, ping);
        }
      }
    }, heartbeatMs).unref();
    return client;
  }

  async function current(c) {
    const active = await authorized(c.active);
    if (closed || c.stopped || (c.ws ? c.ws.readyState !== c.ws.OPEN : c.res.destroyed || c.res.writableEnded)) return false;
    if (active) return true;
    discard(c);
    if (c.ws) c.ws.close(1008, 'Access expired.');
    else if (c.res.writableNeedDrain) c.res.destroy();
    else c.res.end();
    return false;
  }

  // One authorized write at a time per reader. Keep it charged until the
  // socket's write callback, not just until ws.send/res.write returns.
  async function flush(c) {
    c.deadline = setTimeout(() => drop(c), writeTimeout).unref();
    if (!await current(c) || c.stopped) return;
    const frame = c.frames[0];
    const done = err => {
      if (c.stopped) return;
      if (err) return drop(c);
      clearTimeout(c.deadline);
      c.frames.shift();
      c.bytes -= frame.bytes;
      if (c.frames.length) flush(c);
    };
    try {
      if (!c.ws) c.res.write(frame.data, done);
      else if (frame.control === 'ping') {
        // Time the peer from dispatch, not the heartbeat that queued the ping.
        c.pongDeadline = setTimeout(() => drop(c), heartbeatMs).unref();
        c.ws.ping('', done);
      } else if (frame.control === 'pong') c.ws.pong(frame.data, done);
      else c.ws.send(frame.data, done);
    } catch { drop(c); }
  }
  function enqueue(c, frame) {
    if (c.stopped) return;
    if (c.frames.length >= maxFrames || c.bytes + frame.bytes > maxBuffered) return drop(c);
    c.bytes += frame.bytes;
    if (c.frames.push(frame) === 1) flush(c);
  }
  function broadcast({title, body}, bytes) {
    let ws, sse;
    for (const c of clients) {
      if (c.channel !== title || c.stopped) continue;
      if (c.ws) enqueue(c, ws ??= {data: body, bytes: bytes + (bytes < 126 ? 2 : 4)});
      // Each line, including a trailing empty one, is data, not an SSE field.
      else enqueue(c, sse ??= chunk(`data: ${body.replace(/\r\n|[\r\n]/g, '\ndata: ')}\n\n`));
    }
  }

  // Publishing is a normal authorized write, not a cross-origin subscription.
  // Validate before committing; the sender need not stay online for delivery.
  async function publication(reply, active) {
    if (!await authorized(active)) throw deny();
    if (closed) throw unavailable();
    const bytes = validate(reply);
    return async () => broadcast(reply, bytes);
  }

  function accept(req, res, channel, active, submit) {
    const socket = res.socket;
    websocketServer().handleUpgrade(req, socket, heads.get(res), ws => {
      pending.delete(socket);
      heads.set(res, null); // Keep the upgrade marker, release the initial packet.
      res.detachSocket(socket);
      res.statusCode = 101;
      const client = {channel, ws, active, pinging: false};
      add(client, ws);
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => {
        if (!client.pongDeadline) return;
        clearTimeout(client.pongDeadline);
        client.pongDeadline = undefined;
        client.pinging = false;
      });
      ws.on('ping', data => enqueue(client, {control: 'pong', data, bytes: data.length + 2}));
      let busy = false;
      ws.on('message', async (data, binary) => {
        if (binary) { ws.close(1003, 'Text messages only.'); return; }
        if (busy || data.includes(0)) { ws.close(1008, 'Message not permitted.'); return; }
        busy = true;
        try {
          if (await current(client) && !await submit(data.toString('utf8'))) ws.close(1008, 'Message not accepted.');
        } catch (err) {
          ws.close(err.status < 500 ? 1008 : 1011, 'Message not accepted.');
        } finally { busy = false; }
      });
      res.emit('close'); // The HTTP exchange ended; ws now owns the socket.
    });
  }

  async function reply(req, res, reply, {active, submit}) {
    if (res.hasHeader('Access-Control-Allow-Origin') || !await authorized(active)) throw deny();
    if (closed || res.destroyed) throw unavailable();
    validate(reply);
    const isUpgrade = heads.has(res);
    if (isUpgrade && reply.kind !== 'websocket') throw error(400, 'This route does not accept WebSockets.');
    if (reply.kind === 'websocket' && !isUpgrade) {
      res.setHeader('Upgrade', 'websocket');
      throw error(426, 'A WebSocket upgrade is required.');
    }
    if (reply.kind === 'events' && req.method === 'HEAD') { res.writeHead(200, sseHeaders).end(); return; }
    if (req.method !== 'GET') throw error(405, 'Subscriptions require GET.');
    if (clients.size >= subscribers) throw error(503, 'Channel subscriber limit reached.');
    if (isUpgrade) { accept(req, res, reply.title, active, submit); return; }
    res.writeHead(200, sseHeaders);
    enqueue(add({channel: reply.title, res, active}, res), greeting);
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const socket of pending.keys()) socket.destroy();
    for (const c of clients) drop(c);
    wss?.close();
  }
  return {upgrade, isUpgrade: res => heads.has(res), publication, reply, close};
}
