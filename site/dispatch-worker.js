import {boot, step} from './process.js';
import initSqlJs from './sqlite.js';

// A disposable, single-user host for Dispatch only. SQL comes from the
// compiled program; the page can send only a path and native form fields.
const decoder = new TextDecoder('utf-8', {fatal: true});
const read = line => decoder.decode(step(line));
const escapeField = value => value.replaceAll('%', '%25').replaceAll('\t', '%09').replaceAll('\n', '%0A').replaceAll('\r', '%0D');

function statement(db, [operation, sql, params]) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    if (operation === 'execute') {
      stmt.step();
      return db.getRowsModified();
    }
    if (operation !== 'query') throw new Error('Unexpected operation.');
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally { stmt.free(); }
}

function request(db, path, form, api) {
  const method = api ? api.method : form === undefined ? 'GET' : 'POST';
  const type = api ? 'application/json' : form === undefined ? '' : 'application/x-www-form-urlencoded';
  const body = api ? JSON.stringify(api.body) : form ?? '';
  const line = `${method}\t${escapeField(path)}\t\t${type}\t${escapeField(body)}\n`;
  db.run(method === 'GET' ? 'PRAGMA query_only=ON; BEGIN' : 'PRAGMA query_only=OFF; BEGIN IMMEDIATE');
  let reply;
  try {
    let output = read(line);
    let calls = 0;
    while (output.startsWith('SQL\t')) {
      const call = JSON.parse(output.slice(4));
      const batch = call[0] === 'batch';
      calls += batch ? call[1].length : 1;
      if (calls > 128) throw new Error('Too many operations.');
      const value = batch ? call[1].map(([sql, args]) => statement(db, ['execute', sql, args])) : statement(db, call);
      output = read(JSON.stringify(value) + '\n');
    }
    reply = JSON.parse(output);
    if (!['html', 'redirect', 'json', 'empty'].includes(reply.kind)) throw new Error('Unexpected response.');
    db.run(reply.status < 400 ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    db.run('ROLLBACK');
    throw error;
  }
  if (reply.kind === 'redirect' && reply.location === '/' && form !== undefined) return request(db, '/');
  return reply;
}

function stop() { postMessage({error: true}); close(); }
Promise.all([boot(), initSqlJs({locateFile: name => new URL(name, import.meta.url).href})]).then(([, SQL]) => {
  const greeting = read();
  const prefix = 'http\t3\troles\t';
  if (!greeting.startsWith(prefix)) throw new Error('Expected Dispatch SQL router.');
  const db = new SQL.Database();
  db.run('BEGIN');
  for (const step of JSON.parse(greeting.slice(prefix.length))) db.run(step.sql);
  db.run('COMMIT');
  self.onmessage = ({data: {path, form, api}}) => {
    try {
      if (!api) return postMessage(request(db, path, form));
      if (api.method !== 'POST' && api.method !== 'PATCH') throw new Error('Unexpected method.');
      const result = request(db, '/api/notes', undefined, api);
      // Read again in a separate transaction. Never infer rollback from a status.
      const notes = JSON.parse(request(db, '/api/notes').body);
      postMessage({...request(db, '/'), lesson:{result, notes}});
    } catch { stop(); }
  };
  postMessage({ready: true});
}).catch(stop);
