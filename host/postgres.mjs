import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { Client, Connection, Query } from 'pg';
import { appliedPrefix, changes, invalid, maxBytes, maxCalls, maxRows, migrationsValid, parseCall, rowEncoder, staticStatement } from './database.mjs';

// pg buffers and decodes an entire message before emitting a row. Check the
// 1-byte tag + 4-byte length on the plaintext stream, even after a TLS upgrade.
// Allow protocol overhead and wide column descriptions beyond the JSON limit.
class BoundedConnection extends Connection {
  attachListeners(stream) {
    let header = 0, size = 0, remaining = 0;
    super.attachListeners(stream.pipe(new Transform({
      transform(chunk, _, done) {
        let i = 0;
        while (i < chunk.length) {
          if (remaining) {
            const n = Math.min(remaining, chunk.length - i);
            remaining -= n;
            i += n;
          } else {
            if (header) size = size * 256 + chunk[i];
            i++;
            if (++header < 5) continue;
            if (size < 4 || size > 4 * maxBytes) {
              stream.destroy(invalid());
              return done();
            }
            remaining = size - 4;
            header = size = 0;
          }
        }
        done(null, chunk);
      },
    })));
  }
}

function connectionOptions(database) {
  const url = new URL(database);
  // Never pass arbitrary URL options to pg: they can replace the host or TLS
  // configuration, or cause the connection-string parser to read local files.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (/[\x00-\x20\x7f]/.test(database) || !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !host || /[%/\\\s]/.test(host) || url.hash || (url.port && Number(url.port) === 0) ||
      !/^\/[^/]+$/.test(url.pathname)) throw invalid();
  const local = host.toLowerCase() === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  const options = [...url.searchParams];
  if (options.length > 1 || options.some(([k,v]) => k !== 'sslmode' ||
      !(v === 'verify-full' || v === 'require' || (v === 'disable' && local)))) throw invalid();
  const tls = options.length ? options[0][1] !== 'disable' : !local;
  const [user, password, name] = [url.username, url.password, url.pathname.slice(1)].map(decodeURIComponent);
  // A missing credential must never select PGUSER, PGPASSWORD or ~/.pgpass
  // from the HTTP host's environment. Passwordless local auth remains valid.
  if (!user || [user, password, name].some(s => s.includes('\0'))) throw invalid();
  return {host, port:url.port ? Number(url.port) : 5432, user, password: password || (() => ''), database:name,
    sslnegotiation:'postgres', replication:'false',
    ssl:tls ? {rejectUnauthorized:true} : false, connectionTimeoutMillis:5000,
    client_encoding:'UTF8', options:'-c standard_conforming_strings=on -c search_path=public',
    statement_timeout:30000, lock_timeout:5000, application_name:'hum'};
}

// A selected function can perform writes even in a syntactically valid SELECT.
// Keep function calls explicit. Grammar words followed by a grouping expression
// and DDL/DML target names followed by column lists aren't function calls.
const functions = new Set(('abs avg cast ceil ceiling char_length coalesce concat count floor greatest least length lower ltrim max min nullif octet_length replace repeat round rtrim substring sum trim upper').split(' '));
const groups = new Set(('all and any as by character check conflict decimal distinct else exists from having in join key not numeric on or references select set then time timestamp unique using values varchar when where').split(' '));
const name = '[a-z_][a-z_0-9]*';
const targetList = new RegExp(`^(?:CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?|INSERT\\s+INTO\\s+|CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${name}\\s+ON\\s+)(?:public\\.)?${name}\\s*$`, 'i');
const refList = new RegExp(`\\bREFERENCES\\s+(?:public\\.)?${name}\\s*$`, 'i');
function binding(value) {
  if (typeof value !== 'number') return 't';
  return value >= -2147483648 && value <= 2147483647 ? 'i' : 'b';
}
function statement(mode, sql, params) {
  let {source} = staticStatement(mode, sql, params.length);
  // SUM(bigint) already accumulates in numeric. Leave string literals intact.
  if (mode === 'query' && source.includes('hum_sum('))
    source = source.replace(/'(?:[^']|'')*'|\bhum_sum\(/g, part => part === 'hum_sum(' ? 'SUM(' : part);
  const tokens = source.replace(/'(?:[^']|'')*'/g, '#');
  if (/[^a-zA-Z0-9_\s(),.*+\/<>=!%?|;#-]|[^\x00-\x7f]|\b[a-z_][a-z_0-9]{63}|\b(?:pg_\w*|hum_migrations|information_schema|regclass|regproc\w*|schema|tablespace|inherits?|partition|operator|owner|trigger|rule)\b|\b(?:e|b|x|n)#|\?(?:[?|&])|\|\?/i.test(tokens)) throw invalid();
  if (/\bINTO\b/i.test(tokens.replace(/^INSERT\s+INTO\b/i, '')) ||
      /\bFOR\s+(?:UPDATE|SHARE|NO|KEY)\b/i.test(tokens)) throw invalid();
  for (const match of tokens.matchAll(/\b([a-z_][a-z_0-9]*)\s*\(/gi)) {
    const word = match[1].toLowerCase();
    if (groups.has(word) || functions.has(word)) continue;
    const before = tokens.slice(0, match.index + match[1].length);
    if (!targetList.test(before) && !(mode === 'migrate' && refList.test(before))) throw invalid();
  }
  let i = 0;
  // Bind through the extended protocol, never splice data into SQL. Explicit
  // integer typing also preserves the result type of a bare `SELECT ? AS n`.
  return source.replace(/;$/, '').replace(/'(?:[^']|'')*'|\?/g, part => {
    if (part !== '?') return part;
    const value = params[i++];
    if (typeof value !== 'number') return `$${i}`;
    const type = binding(value) === 'i' ? 'integer' : 'bigint';
    return `CAST($${i} AS ${type})`;
  });
}

const marker = 'Hum SQL migration ledger v1';
async function history(client, steps, reviewed) {
  const {rows:[ledger]} = await client.query(`SELECT relkind, relpersistence, relhasrules, relhastriggers, relrowsecurity, relispartition, relhassubclass,
    obj_description(oid, 'pg_class') AS marker FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relname = 'hum_migrations'`);
  if (!ledger) {
    if (reviewed !== undefined) throw invalid();
    const {rows:[{occupied}]} = await client.query(`SELECT EXISTS (SELECT FROM pg_depend
      WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace)
      OR EXISTS (SELECT FROM pg_namespace WHERE nspname <> 'public' AND nspname <> 'information_schema'
        AND left(nspname,3) <> 'pg_') AS occupied`);
    if (occupied) throw invalid();
    return null; // No ledger and no foreign objects. Only migrate may initialize it.
  } else {
    if (ledger.marker !== marker || ledger.relkind !== 'r' || ledger.relpersistence !== 'p' || ledger.relispartition ||
        ledger.relhassubclass || ledger.relhasrules || ledger.relhastriggers || ledger.relrowsecurity) throw invalid();
    const {rows:columns} = await client.query(`SELECT attname, atttypid, attnotnull, atthasdef, attidentity, attgenerated
      FROM pg_attribute WHERE attrelid = 'public.hum_migrations'::regclass AND attnum > 0 ORDER BY attnum`);
    if (columns.length !== 3 || columns.some((col, i) => col.attname !== ['step','id','sql'][i] ||
        col.atttypid !== [23,25,25][i] || !col.attnotnull || col.atthasdef || col.attidentity || col.attgenerated)) throw invalid();
    // PostgreSQL 18+ also records column NOT NULL constraints in pg_constraint.
    const {rows:keys} = await client.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = 'public.hum_migrations'::regclass AND contype <> 'n' ORDER BY contype`);
    if (keys.length !== 2 || keys[0].definition !== 'PRIMARY KEY (step)' || keys[1].definition !== 'UNIQUE (id)') throw invalid();
  }
  const {rows} = await client.query(`SELECT step, CASE WHEN octet_length(id) <= 64 THEN id END AS id,
    CASE WHEN octet_length(sql) <= 8192 THEN sql END AS sql FROM ONLY public.hum_migrations ORDER BY step LIMIT 129`);
  return appliedPrefix(rows, steps, reviewed);
}

function session(database) {
  const options = connectionOptions(database);
  return new Client({...options, connection: new BoundedConnection({ssl: options.ssl})});
}

export async function appliedMigrations(database, steps, reviewed) {
  const client = session(database);
  client.on('error', () => client.end());
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await history(client, steps, reviewed) ?? 0;
  } finally { await client.end(); }
}

async function migrate(client, steps, reviewed) {
  // Take a fresh catalog snapshot after waiting for a concurrent startup.
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await client.query('SELECT pg_advisory_xact_lock(1215655219, 1)');
  const next = await history(client, steps, reviewed);
  if (next === null) {
    await client.query('CREATE TABLE public.hum_migrations (step integer PRIMARY KEY, id text UNIQUE NOT NULL, sql text NOT NULL)');
    await client.query(`COMMENT ON TABLE public.hum_migrations IS '${marker}'`);
  }
  for (let i = next ?? 0; i < steps.length; i++) {
    const {id, sql} = steps[i];
    await client.query({text:statement('migrate', sql, []), queryMode:'extended'});
    await client.query('INSERT INTO public.hum_migrations(step,id,sql) VALUES ($1,$2,$3)', [i + 1,id,sql]);
  }
  await client.query('COMMIT');
}

const scalarTypes = new Set([20,21,23,25,700,701,1042,1043]); // int8/2/4, text, float4/8, char, varchar
function resultEncoder(fields) {
  for (const {dataTypeID} of fields) if (!scalarTypes.has(dataTypeID)) throw invalid();
  return rowEncoder(fields, scalar);
}
function scalar(oid, value) {
  if (value === null) return null;
  if (oid === 20 || oid === 21 || oid === 23) {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw invalid();
    return n;
  }
  return oid === 700 || oid === 701 ? Number(value) : value;
}
// Parse once per session, separately from application plans: pg associates
// ParseComplete with the active query's name, even if a later Parse fails.
class PrepareBegins extends Query {
  prepare(connection) {
    connection.parse({name:'hum_read', text:'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'});
    connection.parse({name:'hum_write', text:'BEGIN ISOLATION LEVEL SERIALIZABLE'});
    connection.sync();
  }
}

// One Sync for BEGIN and its dependent statement. Two client.query calls,
// even in pg pipeline mode, would let a failed BEGIN autocommit the write.
class Statement extends Query {
  constructor(config, opening) {
    super(config);
    this.opening = opening;
  }
  prepare(connection) {
    if (this.opening) {
      connection.bind({statement:this.opening});
      connection.execute({});
    }
    this.send(connection);
  }
  send(connection) { super.prepare(connection); }
  run(client) {
    return new Promise((resolve, reject) => {
      this.once('error', reject);
      this.once('end', result => {
        if (client.getTransactionStatus() !== 'T') return reject(invalid());
        if (this.opening && (!Array.isArray(result) || result[0].command !== 'BEGIN')) return reject(invalid());
        if (this.batch) {
          const commands = Array.isArray(result) ? result : [result];
          const offset = this.opening ? 1 : 0;
          if (commands.length !== this.batch.length + offset) return reject(invalid());
          resolve(commands);
        } else if (this.opening && result.length !== 2) reject(invalid());
        else resolve(this.opening ? result[1] : result);
      });
      client.query(this);
    });
  }
}

// Static mutations cannot return rows. Omit Describe and its NoData reply.
// Only simple scalar bindings survive parseCall; pg's wire writer needs text.
const textValue = value => typeof value === 'number' ? String(value) : value;
class Mutation extends Statement {
  send(connection) {
    if (this.batch) {
      // A later Parse may be skipped on error. Never install speculative names.
      for (const [text, values] of this.batch) {
        connection.parse({text});
        connection.bind({values, valueMapper:textValue});
        connection.execute({});
      }
    } else {
      if (!this.hasBeenParsed(connection)) connection.parse({name:this.name, text:this.text});
      connection.bind({statement:this.name, values:this.values, valueMapper:textValue});
      connection.execute({});
    }
    connection.sync();
  }
  handleRowDescription() { this.failed = true; }
  handleDataRow() { this.failed = true; }
  count(result) {
    if (this.failed || !['INSERT','UPDATE','DELETE'].includes(result.command)) throw invalid();
    return changes(result.rowCount);
  }
  async run(client) {
    const result = await super.run(client);
    if (!this.batch) return this.count(result);
    let counts = '[';
    for (let i = this.opening ? 1 : 0; i < result.length; i++) {
      if (counts.length > 1) counts += ',';
      counts += this.count(result[i]);
    }
    return counts + ']';
  }
}

// pg's protocol decoder already gives us positional UTF-8 strings or null.
// Consume those fields directly: no second array, per-column identity parser,
// row event, or accumulated result. Never throw from a socket callback; drain
// through CommandComplete and ReadyForQuery even after an invalid late row.
class Select extends Statement {
  handleRowDescription(message) {
    if (this.encoder || this.failed) { this.failed = true; return; }
    try { this.encoder = resultEncoder(message.fields); }
    catch { this.failed = true; }
  }
  handleDataRow(message) {
    if (this.failed) return;
    try { this.encoder.add(message.fields); }
    catch { this.failed = true; }
  }
  async run(client) {
    const result = await super.run(client);
    if (this.failed || !this.encoder || result.command !== 'SELECT') throw invalid();
    return this.encoder.result();
  }
}

// Only explicit server rejections establish that a transaction did not commit.
// Never translate a timeout or a lost connection during COMMIT into a conflict.
const conflict = cause => cause.code === '40001' || cause.code === '40P01' || cause.code === '55P03';

export async function openPostgres(database, migrations, disconnect, registerClose, reviewed) {
  let client, closing, connected = false, broken = false;
  let phase = 'idle', readOnly = false, failed = false, conflicted = false, calls = 0, started = false;
  // A plan belongs to one server session. The transformed SQL includes the
  // binding casts; never share a name between int4, int8 and inferred types.
  const plans = new Map(), results = new Map();
  let nextName = 0;
  function plan(mode, sql, values) {
    if (typeof sql !== 'string') throw invalid();
    let shape = '';
    for (const value of values) shape += binding(value);
    const key = mode + shape + ':' + sql;
    const cached = plans.get(key);
    if (cached) return cached;
    const source = statement(mode, sql, values);
    // The lookahead detects overflow; never silently truncate results.
    const plan = {source: mode === 'query' ? `SELECT * FROM (${source}) AS hum_result LIMIT ${maxRows + 1}` : source};
    // Reuse the translation, but not PostgreSQL's parse-time interpretation
    // of quoted constants or parameter types inferred from a previous schema.
    if (plans.size < 64) {
      if (nextName < 64 && !shape.includes('t') && !sql.includes("'")) plan.name = `hum_${nextName++}`;
      plans.set(key, plan);
    }
    return plan;
  }
  function close() {
    if (phase === 'closed') return closing;
    phase = 'closed';
    if (!client) return;
    const stream = client.connection.stream;
    if (!connected) {
      // Calling end() before ReadyForQuery suppresses pg's connect callback.
      if (!stream.closed) {
        closing = new Promise(resolve => stream.once('close', resolve));
        stream.destroy();
      }
    } else {
      const force = setTimeout(() => stream.destroy(), 1000).unref();
      closing = client.end().finally(() => clearTimeout(force));
    }
    return closing;
  }
  try {
    migrationsValid(migrations, reviewed);
    const steps = migrations.map(({id, sql}) => ({id, sql}));
    client = session(database);
    registerClose?.(close);
    client.on('error', () => {
      broken = true;
      if (phase !== 'closed') disconnect?.(); // Withdraw readiness even when there is no pending query.
    });
    await client.connect();
    connected = true;
    await migrate(client, steps, reviewed);
    await new Promise((resolve, reject) => {
      const query = new PrepareBegins({text:'', queryMode:'extended'});
      query.once('error', reject).once('end', resolve);
      client.query(query);
    });
  } catch {
    await close(); // Disconnect rolls back the entire migration batch.
    throw new Error('Could not open or migrate SQL database');
  }
  return {
    begin(read) {
      if (phase !== 'idle' || broken || typeof read !== 'boolean') throw invalid();
      phase = 'active'; readOnly = read; started = false; failed = false; conflicted = false; calls = 0;
    },
    async request(payload) {
      if (phase !== 'active') throw invalid();
      if (failed) return 'null';
      phase = 'request';
      try {
        if (broken || ++calls > maxCalls) throw invalid();
        // Reuse only byte-identical SELECTs in one read-only snapshot. Hits
        // still count against maxCalls. Never serve a row across requests.
        const cached = results.get(payload);
        if (cached !== undefined) return cached;
        const [mode, sql, values] = parseCall(payload);
        if (readOnly && mode !== 'query') throw invalid();
        const opening = started ? undefined : readOnly ? 'hum_read' : 'hum_write';
        if (mode === 'batch') {
          if ((calls += sql.length - 1) > maxCalls) throw invalid();
          // Validate and translate the whole group before writing to the socket.
          for (const pair of sql) pair[0] = statement('execute', pair[0], pair[1]);
          const query = new Mutation({text:'', queryMode:'extended'}, opening);
          query.batch = sql;
          started = true;
          return await query.run(client);
        }
        const {source, name} = plan(mode, sql, values);
        started = true;
        if (mode === 'query') {
          const rows = await new Select({name, text:source, values, queryMode:'extended'}, opening).run(client);
          if (readOnly && results.size < 8) results.set(payload, rows);
          return rows;
        }
        return await new Mutation({name, text:source, values, queryMode:'extended'}, opening).run(client);
      } catch (cause) {
        // A schema change can invalidate several projections together. Retire
        // them all without recycling names that still exist on the server.
        if (cause.code === '0A000' || cause.code === '26000') plans.clear();
        failed = true;
        conflicted = conflict(cause);
        return 'null';
      }
      finally { if (phase === 'request') phase = 'active'; }
    },
    async finish(success) {
      if (phase !== 'active' || typeof success !== 'boolean') throw invalid();
      const commit = success && !failed;
      phase = 'finishing';
      results.clear();
      try {
        const command = commit ? 'COMMIT' : 'ROLLBACK';
        if (broken || (started && ((await client.query(command)).command !== command || client.getTransactionStatus() !== 'I'))) throw invalid();
      } catch (cause) {
        // PostgreSQL rolls back a transaction rejected at COMMIT. A failed
        // ROLLBACK, even after a statement conflict, is never recoverable here.
        if (!commit || broken || !conflict(cause)) {
          await close();
          throw new Error('SQL transaction could not finish');
        }
        conflicted = true;
      }
      if (phase === 'finishing') phase = 'idle';
      return commit && !conflicted;
    },
    get conflicted() { return conflicted; },
    close,
  };
}
