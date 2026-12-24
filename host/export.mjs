import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderDocument } from './server.mjs';
import { inspectApp } from './inspect.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export function emulator() {
  const {sha256} = JSON.parse(readFileSync(join(root, 'web/emulator.json'), 'utf8'));
  const path = join(root, 'web/emu.wasm');
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
  const bytes = readFileSync(path);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('Bundled elf-in-browser checksum mismatch. Restore web/emu.wasm before exporting.');
  }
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
    writeFileSync(join(stage, 'emu.wasm'), emulator());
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
