import { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { error } from './worker.mjs';

const require = createRequire(import.meta.url);
const subscribers = 32, maxText = 16 * 1024, maxBuffered = 64 * 1024;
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
    wss = new WebSocketServer({noServer: true, clientTracking: false, perMessageDeflate: false,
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

  function add(client, transport) {
    clients.add(client);
    transport.once('close', () => {
      clients.delete(client);
      if (!clients.size) { clearInterval(heartbeat); heartbeat = undefined; }
    });
    heartbeat ??= setInterval(() => {
      clients.forEach(async c => {
        if (!await current(c)) return;
        if (c.ws) {
          if (!c.pong) { c.ws.terminate(); return; }
          c.pong = false;
          c.ws.ping();
        } else if (c.res.writableNeedDrain) c.res.destroy();
        else c.res.write(': keep-alive\n\n');
      });
    }, 15000).unref();
  }

  async function current(c) {
    const active = await authorized(c.active);
    if (closed || (c.ws ? c.ws.readyState !== c.ws.OPEN : c.res.destroyed || c.res.writableEnded)) return false;
    if (active) return true;
    if (c.ws) c.ws.close(1008, 'Access expired.');
    else if (c.res.writableNeedDrain) c.res.destroy();
    else c.res.end();
    return false;
  }

  async function broadcast({title, body}, bytes) {
    let frame;
    await Promise.all(Array.from(clients, async c => {
      if (c.channel !== title || !await current(c)) return;
      if (c.ws) {
        if (c.ws.bufferedAmount + bytes > maxBuffered) c.ws.terminate();
        else c.ws.send(body);
      } else if (c.res.writableNeedDrain) c.res.destroy();
      else {
        // Each line, including a trailing empty one, is data, not an SSE field.
        frame ??= `data: ${body.replace(/\r\n|[\r\n]/g, '\ndata: ')}\n\n`;
        c.res.write(frame);
      }
    }));
  }

  // Publishing is a normal authorized write, not a cross-origin subscription.
  // Validate before committing; the sender need not stay online for delivery.
  async function publication(reply, active) {
    if (!await authorized(active)) throw deny();
    if (closed) throw unavailable();
    const bytes = validate(reply);
    return () => broadcast(reply, bytes);
  }

  function accept(req, res, channel, active, submit) {
    const socket = res.socket;
    websocketServer().handleUpgrade(req, socket, heads.get(res), ws => {
      pending.delete(socket);
      heads.set(res, null); // Keep the upgrade marker, release the initial packet.
      res.detachSocket(socket);
      res.statusCode = 101;
      const client = {channel, ws, active, pong: true};
      add(client, ws);
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => { client.pong = true; });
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
    add({channel: reply.title, res, active}, res);
    res.write(': connected\n\n');
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const socket of pending.keys()) socket.destroy();
    for (const c of clients) {
      if (c.ws) c.ws.terminate();
      else c.res.destroy();
    }
    wss?.close();
  }
  return {upgrade, isUpgrade: res => heads.has(res), publication, reply, close};
}
