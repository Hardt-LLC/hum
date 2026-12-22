// Isolate synchronous SQLite from the HTTP event loop and request timer.
import { createInterface } from 'node:readline';
import { openDatabase } from './database.mjs';

const input = createInterface({input: process.stdin, crlfDelay: Infinity});
let db;
try {
  for await (const line of input) {
    if (!db) {
      const [database, steps, expectedFile, reviewed] = JSON.parse(line);
      db = await openDatabase(database, steps, undefined, expectedFile, reviewed);
      console.log(JSON.stringify({ready:true, file:db.file}));
    } else if (line === 'commit' || line === 'rollback') {
      console.log(db.finish(line === 'commit') ? 'committed' : 'discarded');
    } else {
      const tab = line.indexOf('\t');
      const op = line.slice(0, tab);
      if (tab < 0 || (op !== 'SQL' && op !== 'read' && op !== 'write')) throw new Error('Invalid SQL command.');
      // One pipe exchange, but never execute a statement before BEGIN succeeds.
      if (op !== 'SQL') db.begin(op === 'read');
      console.log(db.request(line.slice(tab + 1)));
    }
  }
} catch (cause) {
  // Never send driver diagnostics, SQL or filesystem names across the pipe.
  console.log(cause.cause === 'unsupported' ? 'unsupported' : 'failed');
  process.exitCode = 1;
} finally {
  db?.close();
  input.close();
}
