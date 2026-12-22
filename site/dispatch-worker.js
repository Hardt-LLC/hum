import {boot, step} from './process.js';
import initSqlJs from './sqlite.js';

// A disposable, single-user host for Dispatch only. SQL comes from the
// compiled program. The page supplies only bounded request data, never SQL.
const decoder = new TextDecoder('utf-8', {fatal: true});
const encoder = new TextEncoder();
const maxBodyBytes = 4096;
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

function request(db, path, method = 'GET', type = '', body = '') {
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
  self.onmessage = ({data: {path, form, api, guided}}) => {
    try {
      if (!api) {
        if (form === undefined && (path === '/' || path === '/api/notes')) return postMessage(request(db, path));
        if (!/^\/notes(?:\/[0-9]{1,10}(?:\/remove)?)?$/.test(path) || typeof form !== 'string' || form.length > 65536) {
          throw new Error('Unexpected board request.');
        }
        const result = request(db, path, 'POST', 'application/x-www-form-urlencoded', form);
        return postMessage(result.kind === 'redirect' && result.location === '/' ? request(db, '/') : result);
      }
      const {method, body} = api;
      if (typeof path !== 'string' || !/^\/api\/notes(?:\/[0-9]{1,10})?$/.test(path) ||
          !['GET', 'POST', 'PATCH', 'DELETE'].includes(method) || typeof body !== 'string') {
        return postMessage({inputError:'Choose a Dispatch route and method.'});
      }
      if (body.length > maxBodyBytes || (body.length * 3 > maxBodyBytes && encoder.encode(body).length > maxBodyBytes)) {
        return postMessage({inputError:'Keep the JSON body within 4 KiB of UTF-8.'});
      }
      // Pass the original JSON text (including invalid JSON) to the router.
      const result = request(db, path, method, 'application/json', body);
      // Re-read after writes in new transactions. A GET cannot have changed the board.
      const board = method === 'GET' ? {} : request(db, '/');
      if (guided) board.lesson = {result, notes:JSON.parse(request(db, '/api/notes').body)};
      else board.api = {method, path, result};
      postMessage(board);
    } catch { stop(); }
  };
  postMessage({ready: true});
}).catch(stop);
