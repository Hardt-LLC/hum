import { fileURLToPath } from 'node:url';
import { error } from './worker.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const unavailable = () => error(503, 'HTTP application unavailable.');
const decodeText = bytes => utf8.decode(bytes);

function load(worker, snapshot) {
  return worker.exchange(`LOAD\t${snapshot ?? ''}\n`, bytes => {
    const value = decodeText(bytes);
    if (snapshot !== undefined && value !== snapshot) throw new Error('Incompatible snapshot.');
    return value;
  });
}

// One outstanding exchange per pipe. Readers keep a copy of a committed
// snapshot, never a speculative copy of the writer's mutable state.
function lane(worker) {
  return {worker, tail: Promise.resolve(), pending: 0, snapshot: undefined};
}

export async function startEngine(worker, decodeReply, {database, readers, startReader, startWorker}) {
  const writer = lane(worker), pool = [];
  let store, committed, retired = false;
  function retire() {
    if (retired) return;
    retired = true;
    for (const slot of [writer, ...pool]) {
      slot.worker.stop(unavailable());
      if (slot.sql?.pending) slot.sql.signal('SIGKILL');
      slot.sql?.stop(unavailable());
    }
    store?.close();
  }
  worker.closed.then(retire);

  // A fixed pool: each Rattle worker leases the same connection for its entire
  // lifetime. The pipe cannot interleave statements from two transactions.
  async function connect(slot) {
    if (retired) throw unavailable();
    slot.sql = startWorker({command: process.execPath, args: [fileURLToPath(new URL('./sql-worker.mjs', import.meta.url))],
      frameTimeoutMs: worker.frameTimeoutMs, idleTimeoutMs: 0, env: {NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS}});
    slot.sql.closed.then(retire);
    const result = await slot.sql.exchange(JSON.stringify([database, worker.migrations]) + '\n', decodeText);
    if (result === 'unsupported') throw error(503, 'SQL routers require Node 24.16+ LTS or 26.1+.');
    if (result !== 'ready') throw error(503, 'Cannot open or migrate the SQL database.');
  }
  try {
    if (!worker.migrations && /^[a-z][a-z0-9+.-]*:\/\//i.test(database))
      throw error(503, 'Database URLs require a SQL router.');
    if (worker.stored) {
      const {openStore} = await import('./store.mjs');
      if (retired) throw unavailable();
      store = openStore(database);
      const existing = store.load();
      committed = await load(worker, existing);
      if (existing === undefined) store.save(committed);
    } else if (worker.migrations) {
      if (readers && !/^postgres(?:ql)?:\/\//i.test(database)) throw error(503, 'SQL read workers require PostgreSQL.');
      await connect(writer);
    } else if (readers) throw error(503, 'Read workers require a stored or PostgreSQL router.');
    if (retired) throw unavailable();
    for (let i = 0; i < readers; i++) {
      const reader = lane(startReader());
      pool.push(reader);
      reader.worker.closed.then(retire);
    }
    await Promise.all(pool.map(async reader => {
      const peer = reader.worker;
      if (await peer.probe() !== 'http' || peer.stored !== worker.stored || peer.traced !== worker.traced ||
          peer.roles !== worker.roles || peer.jobs !== worker.jobs ||
          JSON.stringify(peer.migrations) !== JSON.stringify(worker.migrations)) throw unavailable();
      if (store) reader.snapshot = await load(peer, committed);
      else await connect(reader);
    }));
  } catch (cause) {
    retire();
    throw cause.status ? cause : error(503, 'Cannot open the Hum database. Check its path, permissions and exclusive lock.');
  }

  const healthy = slot => !slot.worker.stopped && !slot.sql?.stopped;
  const available = () => !retired && healthy(writer) && pool.every(healthy);
  async function run(slot, line, read, res, trace, active, prepare) {
    if (res?.destroyed) return;
    if (!available()) throw unavailable();
    if (!await active()) throw error(401, 'Session expired.');
    const {sql} = slot;
    const start = performance.now();
    if (trace) trace.queueMs = start - trace.queued;
    let reply, next, refused, deliver, transaction = false;
    try {
      if (sql) {
        // Begin on the first statement, not on dispatch. Rejections and
        // documentation routes need neither a transaction nor a pipe trip.
        let failed = false;
        reply = await slot.worker.exchange(line, decodeReply, async payload => {
          const op = transaction ? 'SQL' : read ? 'read' : 'write';
          const before = trace?.measureSql ? performance.now() : 0;
          if (trace) trace.statements++;
          try {
            const result = await sql.exchange(op + '\t' + payload + '\n', decodeText);
            if (result === 'failed') throw unavailable();
            transaction = true;
            if (result === 'null') failed = true;
            return result;
          } finally {
            if (trace?.measureSql) trace.sqlMs = (trace.sqlMs ?? 0) + (performance.now() - before);
          }
        });
        if (failed && reply.status < 400) {
          reply = {kind: 'json', status: 500, body: '{"error":"Transaction rolled back."}', route: reply.route};
        }
      } else if (store) {
        // Capture the version at dispatch. A write may commit while LOAD is in flight.
        if (slot !== writer && slot.snapshot !== committed) {
          slot.snapshot = await load(slot.worker, committed);
          if (res?.destroyed) return;
        }
        reply = await slot.worker.exchange(line, bytes => {
          const tab = bytes.indexOf(9);
          if (tab < 0 || tab > 65536) throw new Error('Invalid state frame.');
          const response = decodeReply(bytes.subarray(tab + 1));
          if ((tab > 0) !== (!read && response.status < 400)) throw new Error('Missing or unexpected state.');
          if (tab) next = decodeText(bytes.subarray(0, tab));
          return response;
        });
      } else reply = await worker.exchange(line, decodeReply);

      // Once dispatched, the socket no longer owns this write. Finalize a file
      // or validate a publication before commit; notify subscribers only after it.
      if (!read && reply.status < 400) {
        try { deliver = await prepare(reply); }
        catch (cause) { refused = cause; }
      }
      if (transaction) {
        const commit = !refused && reply.status < 400;
        const before = trace?.measureSql ? performance.now() : 0;
        try {
          const result = await sql.exchange(commit ? 'commit\n' : 'rollback\n', decodeText);
          if (result !== (commit ? 'committed' : 'discarded')) throw unavailable();
        } finally {
          if (trace?.measureSql) trace.finishMs = performance.now() - before;
        }
      } else if (next !== undefined && next !== committed) {
        if (refused) await load(worker, committed);
        else {
          store.save(next);
          committed = next;
        }
      }
    } catch (cause) {
      // A failed commit or restoration invalidates the writer. Never reuse it.
      retire();
      throw cause.status ? cause : unavailable();
    } finally {
      if (trace) trace.workerMs = performance.now() - start;
    }
    if (refused) throw refused;
    await deliver?.();
    return reply;
  }

  function enqueue(slot, task) {
    slot.pending++;
    const pending = slot.tail.then(task);
    const done = () => { slot.pending--; };
    slot.tail = pending.then(done, done);
    return pending;
  }

  return {
    available,
    // Disconnected callers can have a write in flight after the HTTP listener closes.
    settled: () => Promise.all([writer.tail, ...pool.map(reader => reader.tail)]),
    // Queue the entire tick, including Redis acquisition and post-commit
    // publication. Shutdown must not split either from the SQL transaction.
    schedule(task, prepare) {
      return enqueue(writer, () => {
        // A preceding request may have retired the writer while this tick waited.
        if (!available()) throw unavailable();
        return task(line => run(writer, line, false, null, null, () => true, prepare));
      });
    },
    exchange(method, line, res, trace, active, prepare) {
      const read = !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
      if (trace) trace.queued = performance.now();
      let slot = writer;
      if (read && pool.length) {
        slot = pool[0];
        for (const reader of pool) if (reader.pending < slot.pending) slot = reader;
      }
      return enqueue(slot, () => run(slot, line, read, res, trace, active, prepare));
    },
  };
}
