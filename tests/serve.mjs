import { once } from 'node:events';
import { resolve } from 'node:path';
import { createServer } from '../host/server.mjs';

export async function serve(t, example, log, options = {}) {
  const server = createServer({
    log, database: ':memory:', ...options,
    command: resolve('hum'), args: ['worker', `examples/${example}`], css: `examples/${example}/app.css`,
  });
  t.after(() => server.drain());
  if (['server', 'gateway', 'ledger', 'dispatch', 'jobs'].includes(example)) await server.probe();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
