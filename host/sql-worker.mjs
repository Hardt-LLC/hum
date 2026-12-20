// One connection, one in-flight operation. Terminating this process releases
// the connection without committing an unfinished request.
import { createInterface } from 'node:readline';
import { openDatabase } from './database.mjs';

const input = createInterface({input: process.stdin, crlfDelay: Infinity});
let db;
try {
  for await (const line of input) {
    if (!db) {
      const [database, steps] = JSON.parse(line);
      db = await openDatabase(database, steps, () => input.close());
      console.log('ready');
    } else if (line === 'commit' || line === 'rollback') {
      const committed = await db.finish(line === 'commit');
      console.log(committed ? 'committed' : db.conflicted ? 'conflict' : 'discarded');
    } else {
      const tab = line.indexOf('\t');
      const op = line.slice(0, tab);
      if (tab < 0 || (op !== 'SQL' && op !== 'read' && op !== 'write')) throw new Error('Invalid SQL command.');
      // One pipe exchange, but never execute a statement before BEGIN succeeds.
      if (op !== 'SQL') await db.begin(op === 'read');
      console.log(await db.request(line.slice(tab + 1)));
    }
  }
} catch (cause) {
  // Never send driver diagnostics, SQL or filesystem names across the pipe.
  console.log(cause.cause === 'unsupported' ? 'unsupported' : 'failed');
  process.exitCode = 1;
} finally {
  await db?.close();
  input.close();
}
