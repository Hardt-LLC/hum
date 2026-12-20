import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from './worker.mjs';

const text = new TextDecoder('utf-8', {fatal: true});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const missing = 'Register router.openapi(title, version, operations) after the routes to export an OpenAPI document.';

// Use only stdio. In particular, do not start the host engine: that would open
// the store, apply migrations or schedule jobs even for a documentation read.
export async function extractOpenApi(command, args) {
  const worker = new Worker({command, args, quiet: false});
  const stop = () => worker.stop(new Error('OpenAPI export interrupted.'));
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'];
  for (const signal of signals) process.on(signal, stop);
  try {
    if (await worker.startup() !== 'http') throw new Error(`This is a live document, not an HTTP router. ${missing}`);
    if (worker.stored) {
      // LOAD with no snapshot uses the router's own initial state, only in RAM.
      await worker.exchange('LOAD\t\n', bytes => JSON.parse(text.decode(bytes)));
    }
    const frame = await worker.exchange('GET\t/openapi.json\t\t\t\n', bytes => bytes);
    if (frame.subarray(0, 4).toString('ascii') === 'SQL\t') throw new Error(`OpenAPI export cannot execute SQL. ${missing}`);
    if (worker.stored && frame[0] !== 9) throw new Error('Unexpected snapshot change during documentation read.');
    const reply = JSON.parse(text.decode(worker.stored ? frame.subarray(1) : frame));
    if (reply?.status !== 200 || reply.kind !== 'json') throw new Error(`GET /openapi.json did not return JSON with status 200. ${missing}`);
    const doc = typeof reply.body === 'string' && JSON.parse(reply.body);
    if (!object(doc) || typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi) || !object(doc.info) || typeof doc.info.title !== 'string' ||
        typeof doc.info.version !== 'string' || !object(doc.paths)) throw new Error('GET /openapi.json did not return a Hum OpenAPI document.');
    // The router orders paths and operations. Preserve those bytes, including
    // schema numeric bounds outside the range of JavaScript's safe integers.
    return reply.body;
  } finally {
    worker.stop();
    await worker.closed;
    for (const signal of signals) process.off(signal, stop);
  }
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  try {
    const spec = await extractOpenApi(fileURLToPath(new URL('../hum', import.meta.url)), ['worker', process.argv[2]]);
    process.stdout.write(spec + '\n');
  } catch (error) {
    console.error(`Cannot export OpenAPI: ${error.message}`);
    process.exitCode = 1;
  }
}
