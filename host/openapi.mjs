import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from './worker.mjs';

const text = new TextDecoder('utf-8', {fatal: true});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const missing = 'Register router.openapi(title, version, operations) after the routes to export an OpenAPI document.';

const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
// Preserve the router's order and optional metadata. Method + path identifies
// an operation even when it has neither an annotation nor an operationId.
function routes(paths, json) {
  const rows = [];
  for (const [path, item] of Object.entries(paths)) {
    if (path.startsWith('x-')) continue;
    if (!path.startsWith('/') || !object(item)) throw new Error('Invalid OpenAPI path item.');
    if ('$ref' in item) throw new Error('Cannot list routes from a referenced OpenAPI path item.');
    for (const [key, operation] of Object.entries(item)) {
      if (!methods.has(key)) continue; // Path items may also declare parameters, servers and descriptions.
      if (!object(operation) || ['summary', 'operationId'].some(field => field in operation && typeof operation[field] !== 'string')) {
        throw new Error('Invalid OpenAPI operation metadata.');
      }
      const {summary, operationId} = operation;
      rows.push({method: key.toUpperCase(), path, summary, operationId});
    }
  }
  if (json) return JSON.stringify(rows, null, 2);
  // Keep one printable row per operation even for app-authored control text.
  const field = value => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0).toString(16)}}`);
  return rows.map(({method, path, summary, operationId}) =>
    `${method} ${field(path)}${operationId ? `  [${field(operationId)}]` : ''}${summary ? `  ${field(summary)}` : ''}`
  ).join('\n') || 'No documented routes.';
}

function parseJson(bytes) {
  // JSON.parse errors can quote the payload. Don't turn app data into CLI diagnostics.
  try { return JSON.parse(bytes); }
  catch { throw new Error('GET /openapi.json returned invalid JSON.'); }
}

// Use only stdio. In particular, do not start the host engine: that would open
// the store, apply migrations or schedule jobs even for a documentation read.
export async function extractOpenApi(command, args, format = 'openapi') {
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
    const reply = parseJson(text.decode(worker.stored ? frame.subarray(1) : frame));
    if (reply?.status !== 200 || reply.kind !== 'json') throw new Error(`GET /openapi.json did not return JSON with status 200. ${missing}`);
    const doc = typeof reply.body === 'string' && parseJson(reply.body);
    if (!object(doc) || typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi) || !object(doc.info) || typeof doc.info.title !== 'string' ||
        typeof doc.info.version !== 'string' || !object(doc.paths)) throw new Error('GET /openapi.json did not return a Hum OpenAPI document.');
    // The router orders paths and operations. Preserve those bytes, including
    // schema numeric bounds outside the range of JavaScript's safe integers.
    return format === 'openapi' ? reply.body : routes(doc.paths, format === 'json');
  } finally {
    worker.stop();
    await worker.closed;
    for (const signal of signals) process.off(signal, stop);
  }
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  const [pkg, mode, flag, ...extra] = process.argv.slice(2);
  try {
    if (!pkg || (mode !== undefined && mode !== '--routes') || (flag !== undefined && flag !== '--json') || extra.length) {
      throw new Error('Expected <package> [--routes [--json]].');
    }
    const format = flag ? 'json' : mode ? 'routes' : 'openapi';
    const result = await extractOpenApi(fileURLToPath(new URL('../hum', import.meta.url)), ['worker', pkg], format);
    process.stdout.write(result + '\n');
  } catch (error) {
    console.error(`${mode === '--routes' ? 'Cannot list routes' : 'Cannot export OpenAPI'}: ${error.message}`);
    process.exitCode = 1;
  }
}
