import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, devEnv } from './worker.mjs';

// Run the candidate before publishing it. A malformed initial frame must not
// replace a working build or turn into an unusable browser download.
export async function inspectApp(pkg, binary) {
  const worker = new Worker({
    command: fileURLToPath(new URL('../hum', import.meta.url)), args: ['worker', pkg],
    env: {...devEnv(), HUM_CANDIDATE: binary}, quiet: false,
  });
  // Watch signals the whole build group. The Docker client has a separate
  // group, so keep this process alive until the worker has been reaped.
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'];
  const cancel = () => worker.stop(new Error('Inspection interrupted.'));
  for (const signal of signals) process.on(signal, cancel);
  try {
    return await worker.probe();
  } finally {
    worker.stop();
    await worker.closed;
    for (const signal of signals) process.off(signal, cancel);
  }
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  process.stdout.write(await inspectApp(process.argv[2], process.argv[3]));
}
