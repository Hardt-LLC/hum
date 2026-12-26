import { fileURLToPath } from 'node:url';
import { error } from './worker.mjs';
import { parseCall } from './database.mjs';

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const unavailable = () => error(503, 'HTTP application unavailable.');
const decodeText = bytes => utf8.decode(bytes);

// The driver owns rejection and rollback. A malformed frame must not turn
// optional statement accounting into a fatal worker protocol error.
function statementCount(payload) {
  if (payload.startsWith('["query",') || payload.startsWith('["execute",')) return 1;
  try {
    const [mode, sql] = parseCall(payload);
    return mode === 'batch' ? sql.length : 1;
  } catch { return 0; }
}

function load(worker, snapshot) {
  return worker.exchange(`LOAD\t${snapshot ?? ''}\n`, bytes => {
    const value = decodeText(bytes);
    if (snapshot !== undefined && value !== snapshot) throw new Error('Incompatible snapshot.');
    return value;
  });
}

// One outstanding exchange per pipe. Readers keep a copy of a committed
// snapshot, never a speculative copy of the writer's mutable state.
function lane(worker, waiting) {
  return {worker, waiting, tail: Promise.resolve(), pending: 0, snapshot: undefined};
}

export async function startEngine(worker, decodeReply, {database, preview, expectedFiles, reviewedMigrations, readers = 0, writers = 1, startPeer, startWorker, shared, observeDependencies}) {
  const writeQueue = [], readQueue = [];
  let queued = 0;
  const writer = lane(worker, writeQueue), all = [writer], writePool = [writer], readPool = [];
  const postgres = /^postgres(?:ql)?:\/\//i.test(database);
  let store, committed, retired = false;
  function retire() {
    if (retired) return;
    retired = true;
    for (const slot of all) {
      slot.closePg?.();
      slot.worker.stop(unavailable());
      if (slot.sql?.pending) slot.sql.signal('SIGKILL');
      slot.sql?.stop(unavailable());
    }
    store?.close();
  }
  worker.closed.then(retire);

  // Startup and finalization run outside the Rattle frame timer. A timeout
  // withdraws every lane, including a session still waiting on migration locks.
  async function bounded(operation) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(error(504, 'Database response timed out.'));
        retire();
      }, worker.frameTimeoutMs).unref();
    });
    try {
      const result = await Promise.race([operation, deadline]);
      if (retired) throw unavailable();
      return result;
    } finally { clearTimeout(timer); }
  }

  // One asynchronous PostgreSQL connection per Rattle worker. Only synchronous
  // SQLite needs a killable child so a long statement cannot stall HTTP.
  async function connect(slot) {
    if (retired) throw unavailable();
    if (postgres) {
      const {openPostgres} = await import('./postgres.mjs');
      if (retired) throw unavailable();
      try {
        slot.pg = await bounded(openPostgres(database, worker.migrations, retire, close => { slot.closePg = close; }, reviewedMigrations));
      } catch (cause) {
        if (cause.status === 504) throw cause;
        throw error(503, 'Cannot open or migrate the SQL database.');
      }
      return;
    }
    const args = [fileURLToPath(new URL('./sql-worker.mjs', import.meta.url))];
    if (preview) args.push('--preview');
    slot.sql = startWorker({command: process.execPath, args,
      frameTimeoutMs: worker.frameTimeoutMs, idleTimeoutMs: 0, env: {NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS}});
    slot.sql.closed.then(retire);
    const setup = [database, worker.migrations, expectedFiles?.database];
    if (reviewedMigrations !== undefined) setup.push(reviewedMigrations);
    const result = await slot.sql.exchange(JSON.stringify(setup) + '\n', decodeText);
    if (result === 'unsupported') throw error(503, 'SQL routers require Node 24.16+ LTS or 26.1+.');
    if (result === 'failed') throw error(503, 'Cannot open or migrate the SQL database.');
    const opened = JSON.parse(result);
    if (opened.ready !== true) throw unavailable();
    slot.file = opened.file;
  }
  try {
    if (!worker.migrations && /^[a-z][a-z0-9+.-]*:\/\//i.test(database))
      throw error(503, 'Database URLs require a SQL router.');
    if (writers > 1 && (!worker.migrations || !postgres))
      throw error(503, 'Parallel writes require a PostgreSQL router.');
    if (worker.stored) {
      const {openStore} = await import('./store.mjs');
      if (retired) throw unavailable();
      store = openStore(database, expectedFiles?.database);
      const existing = store.load();
      committed = await load(worker, existing);
      if (existing === undefined) store.save(committed);
    } else if (worker.migrations) {
      if (readers && !postgres) throw error(503, 'SQL read workers require PostgreSQL.');
      await connect(writer);
    } else if (readers) throw error(503, 'Read workers require a stored or PostgreSQL router.');
    if (retired) throw unavailable();
    while (all.length < writers + readers) {
      const slot = lane(startPeer(), all.length < writers ? writeQueue : readQueue);
      (all.length < writers ? writePool : readPool).push(slot);
      all.push(slot);
      slot.worker.closed.then(retire);
    }
    await Promise.all(all.slice(1).map(async slot => {
      const peer = slot.worker;
      if (await peer.probe() !== 'http' || !peer.sameProtocol(worker)) throw unavailable();
      if (store) slot.snapshot = await load(peer, committed);
      else await connect(slot);
    }));
  } catch (cause) {
    retire();
    if (postgres) await Promise.all(all.map(slot => slot.closePg?.()));
    throw cause.status ? cause : error(503, 'Cannot open the Hum database. Check its path, permissions and exclusive lock.');
  }

  const healthy = slot => !slot.worker.stopped && !slot.sql?.stopped;
  const available = () => !retired && (!shared || shared.available) && all.every(healthy);
  async function run(slot, line, read, res, trace, active, prepare) {
    if (res?.destroyed) return;
    if (!available()) throw unavailable();
    if (trace) trace.queueMs = performance.now() - trace.queued;
    if (!await active()) throw error(401, 'Session expired.');
    if (shared && !shared.available) throw unavailable();
    const {sql, pg} = slot;
    const trial = !read && preview?.trial;
    const start = trace ? performance.now() : 0;
    let reply, next, refused, deliver, transaction = false;
    try {
      if (sql || pg) {
        // Begin on the first statement, not on dispatch. Rejections and
        // documentation routes need neither a transaction nor a pipe trip.
        let failed = false;
        reply = await slot.worker.exchange(line, decodeReply, async payload => {
          const before = trace?.measureSql ? performance.now() : 0;
          if (trace?.statements !== undefined) trace.statements += statementCount(payload);
          try {
            let result;
            if (pg) {
              if (!transaction) pg.begin(read);
              result = await pg.request(payload);
            } else {
              const op = transaction ? 'SQL' : read ? 'read' : 'write';
              result = await sql.exchange(op + '\t' + payload + '\n', decodeText);
              if (result === 'failed') throw unavailable();
            }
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
      if (!read && !trial && reply.status < 400) {
        try {
          const action = prepare(reply);
          if (action) deliver = await action;
        } catch (cause) { refused = cause; }
      }
      if (transaction) {
        const commit = !refused && reply.status < 400;
        const before = trace?.measureSql ? performance.now() : 0;
        try {
          if (trial) {
            // The local preview inspects both successful and refused writes.
            // It never commits a trial, saves a file or publishes an event.
            trial.result = await sql.exchange(`trial\t${trial.team}\n`, decodeText);
            if (!['unchanged', 'scoped', 'outside'].includes(trial.result)) throw unavailable();
          } else if (pg) {
            const committed = await bounded(pg.finish(commit));
            if (!pg.conflicted && committed !== commit) throw unavailable();
          } else {
            const result = await sql.exchange(commit ? 'commit\n' : 'rollback\n', decodeText);
            if (result !== (commit ? 'committed' : 'discarded')) throw unavailable();
          }
          if (pg?.conflicted) {
            // Return before any queued publication. No automatic replay: a
            // handler may also have performed work outside this transaction.
            if (!read && reply.conflict !== undefined)
              return {kind: 'html', status: 409, title: 'Transaction conflict', body: reply.conflict, route: reply.route};
            return {kind: 'json', status: 409, body: '{"error":"Transaction conflict. Reload and try again."}', route: reply.route};
          }
        } finally {
          if (trace?.measureSql) {
            trace.finishMs = performance.now() - before;
            trace.finishOperation = commit && !trial ? 'commit' : 'rollback';
          }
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
    if (deliver) await deliver();
    return reply;
  }

  function enqueue(slot, task) {
    slot.pending++;
    const pending = slot.tail.then(task);
    const done = () => {
      if (--slot.pending === 0 && slot.waiting.length) slot.waiting.shift()(slot);
    };
    slot.tail = pending.then(done, done);
    return pending;
  }

  // Readiness never dispatches an application route. Share probes, never queue
  // one behind live work, and never touch a transaction outside its own lane.
  let check, nextCheck = 0;
  async function checkSql(slot) {
    if (!available()) return;
    const payload = '["query","SELECT 1 AS ok",[]]';
    const {pg, sql} = slot;
    if (pg) pg.begin(true);
    const rows = pg ? await bounded(pg.request(payload)) : await sql.exchange('read\t' + payload + '\n', decodeText);
    if (rows !== '[{"ok":1}]') throw unavailable();
    const ended = pg ? await bounded(pg.finish(false)) === false && !pg.conflicted : await sql.exchange('rollback\n', decodeText) === 'discarded';
    if (!ended) throw unavailable();
  }
  observeDependencies?.({
    snapshot: () => ({worker:all.every(slot => !slot.worker.stopped), redis:shared?.available,
      sql:worker.migrations ? !retired && all.every(slot => slot.pg || (slot.sql && !slot.sql.stopped)) : undefined}),
    async ready() {
      if (!available() || (!worker.migrations && !shared)) return available();
      if (!check && performance.now() >= nextCheck) {
        nextCheck = performance.now() + 1000;
        const probes = [];
        if (worker.migrations) for (const slot of all) {
          if (!slot.pending) probes.push(enqueue(slot, () => checkSql(slot)).catch(retire));
        }
        // Session/queue health is independent of SQL. Never take a busy lane
        // or retire its worker just because the Redis socket stopped answering.
        if (shared) probes.push(shared.check());
        check = Promise.all(probes).then(results => !results.includes(false)).finally(() => { check = undefined; });
      }
      return await check !== false && available();
    },
  });

  return {
    file:store?.file ?? writer.file,
    available,
    get queued() { return queued; },
    // Disconnected callers can have a write in flight after the HTTP listener closes.
    async settled() {
      // A completion can assign the next queued request to that same lane.
      while (all.some(slot => slot.pending)) await Promise.all(all.map(slot => slot.tail));
      if (postgres) await Promise.all(all.map(slot => slot.closePg()));
    },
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
      const pool = read && readPool.length ? readPool : writePool;
      queued++;
      const dispatch = slot => enqueue(slot, () => {
        queued--;
        return run(slot, line, read, res, trace, active, prepare);
      });
      if (pool.length === 1) return dispatch(pool[0]);
      for (const slot of pool) if (!slot.pending) return dispatch(slot);
      // A slow transaction must not strand work behind it while a peer is idle.
      // Only unassigned requests move; a running handler never changes sessions.
      return new Promise((resolve, reject) => {
        pool[0].waiting.push(slot => dispatch(slot).then(resolve, reject));
      });
    },
  };
}
