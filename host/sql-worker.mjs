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
    } else if (line === 'read' || line === 'write') {
      await db.begin(line === 'read');
      console.log('started');
    } else if (line === 'commit' || line === 'rollback') {
      console.log(await db.finish(line === 'commit') ? 'committed' : 'discarded');
    } else if (line.startsWith('SQL\t')) {
      console.log(await db.request(line.slice(4)));
    } else throw new Error('Invalid SQL command.');
  }
} catch (cause) {
  // Never send driver diagnostics, SQL or filesystem names across the pipe.
  console.log(cause.cause === 'unsupported' ? 'unsupported' : 'failed');
  process.exitCode = 1;
} finally {
  await db?.close();
  input.close();
}
