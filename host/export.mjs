import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderDocument } from './server.mjs';
import { inspectApp } from './inspect.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const revision = '7bb28524d8a404fb3e511551e39e7a8d207f8e58';
const digest = 'cc52c9ccbfdf47b8c335e43b8dbbb06b95923fdb5e10a946fd161285e2c44785';

// Fetch at build time only. Check cached bytes too: the export runs this code.
export async function emulator() {
  const cache = join(root, '.hum', `emu-${digest}.wasm`);
  const cached = existsSync(cache);
  let bytes;
  if (cached) bytes = readFileSync(cache);
  else {
    const url = `https://raw.githubusercontent.com/mikamika06/elf-in-browser/${revision}/docs/emu.wasm`;
    const response = await fetch(url, {signal: AbortSignal.timeout(30000), redirect: 'error'});
    if (!response.ok) throw new Error(`Could not download elf-in-browser: HTTP ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error(`Unexpected elf-in-browser checksum. Check ${cached ? cache : revision} before exporting.`);
  }
  if (!cached) writeFileSync(cache, bytes);
  return bytes;
}

export async function exportApp(pkg, demo) {
  if (!/^[a-zA-Z_]\w*(\/[a-zA-Z_]\w*)*$/.test(pkg)) throw new Error('Invalid package name.');
  const name = basename(pkg);
  const output = demo ? join(root, '.hum/site/try', name) : join(root, '.hum/export', pkg.replaceAll('/', '-'));
  mkdirSync(dirname(output), {recursive: true});
  const stage = mkdtempSync(output + '.');
  try {
    const copy = (source, target = basename(source)) => {
      const path = join(root, source);
      if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${source}`);
      copyFileSync(path, join(stage, target));
    };
    copy(`.hum/bin/${pkg}/${name}`, 'app.elf');
    if (await inspectApp(pkg, join(stage, 'app.elf')) === 'http') {
      throw new Error(`HTTP applications need a server. Use ./hum serve ${pkg} instead of exporting to a browser.`);
    }
    copy('.hum/bin/rattle-licenses.tar.gz');
    copy('LICENSE', 'hum-license.txt');
    for (const file of ['hum.js', 'local.js', 'machine.js', 'process.js', 'wire.mjs', 'elf-license.txt']) copy(`web/${file}`);
    writeFileSync(join(stage, 'emu.wasm'), await emulator());
    const css = `${pkg}/app.css`;
    const stylesheet = existsSync(join(root, css)) ? './app.css' : undefined;
    if (stylesheet) copy(css);
    const page = {title: demo ?? name, stylesheet, browser: true};
    const loading = '<p role="status">Starting the app in this tab…</p><noscript>Enable JavaScript and WebAssembly to run this app.</noscript>';
    writeFileSync(join(stage, 'index.html'), renderDocument(page, loading));
    // mkdtemp creates a private directory; publish with normal directory permissions.
    chmodSync(stage, 0o755 & ~process.umask());
    rmSync(output, {recursive: true, force: true});
    renameSync(stage, output);
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
  console.log(`Exported ${pkg} to ${relative(root, output)}/. Serve this directory over HTTP.`);
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  await exportApp(process.argv[2]);
}
