import { resolve } from 'node:path';
import { migrationStatus, openDatabase } from './database.mjs';
import { Worker } from './worker.mjs';

// Use only the compiled greeting. No listener, request or job tick can run.
const pkg = process.argv[2];
const database = process.env.HUM_DATABASE ?? `.hum/data/${pkg}.sqlite`;
const worker = new Worker({command: resolve('hum'), args: ['worker', pkg]});
try {
  await worker.probe();
  if (!worker.migrations) throw new Error('Expected a compiled run_sql or run_sql_jobs application.');
  if (!database || database === ':memory:') throw new Error('Choose a persistent HUM_DATABASE for migrations.');
  const mode = process.argv[3];
  if (mode === '--status' || mode === '--check') {
    const applied = await migrationStatus(database, worker.migrations);
    const pending = worker.migrations.length - applied;
    for (const [i, step] of worker.migrations.entries()) console.log(`${i < applied ? 'applied' : 'pending'}\t${step.id}`);
    console.log(`${applied} applied, ${pending} pending in ${pkg}.`);
    if (mode === '--check' && pending) process.exitCode = 2;
  } else {
    if (mode !== undefined) throw new Error('Unexpected migration option.');
    const db = await openDatabase(database, worker.migrations);
    await db.close();
    console.log(`Schema up to date: ${worker.migrations.length} migration(s) in ${pkg}.`);
  }
} catch (error) {
  console.error(error.cause === 'unsupported' ? 'SQLite SQL routers require Node 24.16+ LTS or 26.1+.' :
    !worker.migrations || !database || database === ':memory:' ? error.message :
    'Migration failed. Check the adapter, database, access, lock and migration history.');
  process.exitCode = 1;
} finally {
  worker.stop();
  await worker.closed;
}
