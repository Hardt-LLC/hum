import { testClient } from '../host/testing.mjs';

export async function serve(t, example, log, options = {}) {
  const client = await testClient(t, {log, ...options, pkg: `examples/${example}`});
  return client.origin;
}
