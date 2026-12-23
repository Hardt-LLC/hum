import { resolve } from 'node:path';
import { loadMigrationCompat, migrationsValid, migrationStatus, openDatabase } from './database.mjs';
import { Worker } from './worker.mjs';

// Use only the compiled greeting. No listener, request or job tick can run.
const pkg = process.argv[2];
const database = process.env.HUM_DATABASE ?? `.hum/data/${pkg}.sqlite`;
const worker = new Worker({command: resolve('hum'), args: ['worker', pkg]});
try {
  await worker.probe();
  if (!worker.migrations) throw new Error('Expected a compiled run_sql or run_sql_jobs application.');
  const mode = process.argv[3], steps = worker.migrations;
  if (process.argv.length > 4 || ![undefined, '--manifest', '--check', '--status', '--plan'].includes(mode)) throw new Error('Unexpected migration option.');
  if (mode === '--manifest') {
    migrationsValid(steps);
    console.log(JSON.stringify(steps)); // Export the compiled declaration without opening a database.
  } else {
    if (!database || database === ':memory:') throw new Error('Choose a persistent HUM_DATABASE for migrations.');
    const reviewed = loadMigrationCompat(process.env.HUM_MIGRATIONS_COMPAT);
    if (mode === '--plan') {
      const applied = await migrationStatus(database, steps, reviewed);
      console.log(JSON.stringify({applied, pending:steps.slice(applied)}));
    } else if (mode === '--status' || mode === '--check') {
      const applied = await migrationStatus(database, steps, reviewed);
      const current = Math.min(steps.length, applied), pending = steps.length - current;
      for (const [i, step] of (reviewed ?? steps).entries()) {
        const label = i < steps.length ? (i < current ? 'applied' : 'pending') : (i < applied ? 'reviewed-applied' : 'reviewed-only');
        console.log(`${label}\t${step.id}`);
      }
      console.log(`${current} applied, ${pending} pending in ${pkg}.` + (reviewed ? ` ${applied - current} reviewed future step(s) applied.` : ''));
      if (mode === '--check' && pending) process.exitCode = 2;
    } else {
      const db = await openDatabase(database, steps, undefined, undefined, reviewed);
      await db.close();
      console.log(reviewed ? `Verified compatible schema for ${pkg}; no migrations applied.` : `Schema up to date: ${steps.length} migration(s) in ${pkg}.`);
    }
  }
} catch (error) {
  console.error(error.cause === 'unsupported' ? 'SQLite SQL routers require Node 24.16+ LTS or 26.1+.' :
    !worker.migrations || !database || database === ':memory:' ? error.message :
    'Migration failed. Check the adapter, database, access, lock, migration history and any compatibility manifest.');
  process.exitCode = 1;
} finally {
  worker.stop();
  await worker.closed;
}
