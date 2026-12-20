import { error } from './worker.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const unavailable = () => error(503, 'HTTP application unavailable.');

function load(worker, snapshot) {
  return worker.exchange(`LOAD\t${snapshot ?? ''}\n`, bytes => {
    const value = utf8.decode(bytes);
    if (snapshot !== undefined && value !== snapshot) throw new Error('Incompatible snapshot.');
    return value;
  });
}

// One outstanding exchange per pipe. Readers keep a copy of a committed
// snapshot, never a speculative copy of the writer's mutable state.
function lane(worker) {
  return {worker, tail: Promise.resolve(), pending: 0, snapshot: undefined};
}

export async function startEngine(worker, decodeReply, {database, readers, startReader}) {
  const writer = lane(worker), pool = [];
  let store, committed, retired = false;
  function retire() {
    if (retired) return;
    retired = true;
    worker.stop(unavailable());
    for (const reader of pool) reader.worker.stop(unavailable());
    store?.close();
  }
  worker.closed.then(retire);
  try {
    if (worker.stored) {
      const {openStore} = await import('./store.mjs');
      if (retired) throw unavailable();
      store = openStore(database);
      const existing = store.load();
      committed = await load(worker, existing);
      if (existing === undefined) store.save(committed);
      for (let i = 0; i < readers; i++) {
        const reader = lane(startReader());
        pool.push(reader);
        reader.worker.closed.then(retire);
      }
      await Promise.all(pool.map(async reader => {
        if (await reader.worker.probe() !== 'http' || !reader.worker.stored) throw unavailable();
        reader.snapshot = await load(reader.worker, committed);
      }));
    } else if (readers) throw error(503, 'Read workers require a stored router.');
  } catch (cause) {
    retire();
    throw cause.status ? cause : error(503, 'Cannot open the Hum database. Check its path, permissions and exclusive lock.');
  }

  const available = () => !retired && !worker.stopped && pool.every(reader => !reader.worker.stopped);
  async function run(slot, line, read, res) {
    if (res.destroyed) return;
    if (!available()) throw unavailable();
    try {
      if (!store) return await worker.exchange(line, decodeReply);
      // Capture the version at dispatch. A write can commit while LOAD is in flight.
      if (slot !== writer && slot.snapshot !== committed) {
        slot.snapshot = await load(slot.worker, committed);
        if (res.destroyed) return;
      }
      let next;
      const reply = await slot.worker.exchange(line, bytes => {
        const tab = bytes.indexOf(9);
        if (tab < 0 || tab > 65536) throw new Error('Invalid state frame.');
        const response = decodeReply(bytes.subarray(tab + 1));
        if ((tab > 0) !== (!read && response.status < 400)) throw new Error('Missing or unexpected state.');
        if (tab) next = utf8.decode(bytes.subarray(0, tab));
        return response;
      });
      if (next !== undefined && next !== committed) {
        // Once dispatched, finish this commit even if the client has gone.
        // A failed commit invalidates the in-memory writer; never reuse it.
        store.save(next);
        committed = next;
      }
      return reply;
    } catch (cause) {
      retire();
      throw cause.status ? cause : unavailable();
    }
  }

  return {
    available,
    // Disconnected callers can have a write in flight after the HTTP listener closes.
    settled: () => writer.tail,
    exchange(method, line, res) {
      const read = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
      let slot = writer;
      if (read && pool.length) {
        slot = pool[0];
        for (const reader of pool) if (reader.pending < slot.pending) slot = reader;
      }
      slot.pending++;
      const pending = slot.tail.then(() => run(slot, line, read, res));
      const done = () => { slot.pending--; };
      slot.tail = pending.then(done, done);
      return pending;
    },
  };
}
