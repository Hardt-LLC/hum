// One connection, one in-flight operation. The parent can terminate a blocked
// sqlite3_step without blocking HTTP, and SQLite rolls back unfinished writes.
import { createInterface } from 'node:readline';
import { openSql } from './sql.mjs';

const input = createInterface({input: process.stdin, crlfDelay: Infinity});
let db;
try {
  for await (const line of input) {
    if (!db) {
      const [path, steps] = JSON.parse(line);
      db = openSql(path, steps);
      console.log('ready');
    } else if (line === 'read' || line === 'write') {
      db.begin(line === 'read');
      console.log('started');
    } else if (line === 'commit' || line === 'rollback') {
      console.log(db.finish(line === 'commit') ? 'committed' : 'discarded');
    } else if (line.startsWith('SQL\t')) {
      console.log(db.request(line.slice(4)));
    } else throw new Error('Invalid SQL command.');
  }
} catch (cause) {
  // Never send driver diagnostics, SQL or filesystem names across the pipe.
  console.log(cause.cause === 'unsupported' ? 'unsupported' : 'failed');
  process.exitCode = 1;
} finally {
  db?.close();
  input.close();
}
