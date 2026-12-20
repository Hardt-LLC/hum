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

function request(db, path, form) {
  const line = form === undefined ? `GET\t${escapeField(path)}\t\t\t\n` :
    `POST\t${escapeField(path)}\t\tapplication/x-www-form-urlencoded\t${escapeField(form)}\n`;
  db.run(form === undefined ? 'PRAGMA query_only=ON; BEGIN' : 'PRAGMA query_only=OFF; BEGIN IMMEDIATE');
  let reply;
  try {
    let output = read(line);
    for (let calls = 0; output.startsWith('SQL\t'); calls++) {
      if (calls === 128) throw new Error('Too many operations.');
      const value = statement(db, JSON.parse(output.slice(4)));
      output = read(JSON.stringify(value) + '\n');
    }
    reply = JSON.parse(output);
    if (!['html', 'redirect', 'json'].includes(reply.kind)) throw new Error('Unexpected response.');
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
  self.onmessage = ({data: {path, form}}) => {
    try { postMessage(request(db, path, form)); } catch { stop(); }
  };
  postMessage({ready: true});
}).catch(stop);
