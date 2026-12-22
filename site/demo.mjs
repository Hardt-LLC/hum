import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { emulator } from '../host/export.mjs';
import { renderDocument } from '../host/server.mjs';

// Publish only this reviewed example, never arbitrary HTTP apps, databases or
// configuration. Both the native server and the demo use the same executable.
export async function exportDispatch() {
  const dir = new URL('../.hum/site/try/dispatch/', import.meta.url);
  mkdirSync(dir, {recursive: true});
  const copy = (source, name) => copyFileSync(new URL(source, import.meta.url), new URL(name, dir));
  for (const file of ['process.js', 'wire.mjs', 'elf-license.txt']) copy(`../web/${file}`, file);
  for (const file of ['dispatch.js', 'dispatch-worker.js']) copy(file, file);
  copy('../examples/dispatch/app.css', 'app.css');
  copy('../.hum/bin/examples/dispatch/dispatch', 'app.elf');
  copy('../.hum/bin/rattle-licenses.tar.gz', 'rattle-licenses.tar.gz');
  copy('../LICENSE', 'hum-license.txt');
  const sqlite = '../node_modules/sql.js/';
  copy(sqlite + 'LICENSE', 'sql-license.txt');
  copy(sqlite + 'AUTHORS', 'sql-authors.txt');
  copy(sqlite + 'dist/sql-wasm-browser.wasm', 'sql-wasm-browser.wasm');
  // sql.js distributes a classic browser script. Expose its initializer to
  // the module worker without evaluating code strings or loading a CDN.
  const source = readFileSync(new URL(sqlite + 'dist/sql-wasm-browser.js', import.meta.url), 'utf8');
  // Its classic loader clears `module` before starting Emscripten. Bind that
  // name locally: an undeclared assignment is an error in an ES module.
  writeFileSync(new URL('sqlite.js', dir), 'let module;\n' + source + '\nexport default initSqlJs;\n');
  writeFileSync(new URL('emu.wasm', dir), await emulator());
  const page = {title: 'Dispatch · Hum', stylesheet: './app.css', script: './dispatch.js'};
  const body = `<aside class="preview">Private demo. Reloading clears your notes.</aside>
    <details id="lesson" hidden>
      <summary>Try the JSON API</summary>
      <form>
        <p id="step"></p>
        <label>Example note<input name="example" value="Test the backup alarm." maxlength="361" autocomplete="off"></label>
        <code id="request"></code>
        <button></button>
      </form>
      <output aria-live="polite"></output>
    </details>
    <details id="workbench" hidden>
      <summary>API console</summary>
      <p>Run a request against this tab’s board. Use example data, not secrets.</p>
      <form autocomplete="off">
        <div class="request-line">
          <label>Method<select name="verb"><option>GET</option><option>POST</option><option>PATCH</option><option>DELETE</option></select></label>
          <label>Route<select name="resource"><option value="collection">/api/notes</option><option value="item">/api/notes/:id</option></select></label>
          <label hidden>Note ID<input name="identifier" inputmode="numeric" value="2" maxlength="10"></label>
        </div>
        <p id="route-help"></p>
        <label hidden>JSON body<textarea name="payload" rows="5" maxlength="4097" spellcheck="false" autocapitalize="off" aria-describedby="body-limit"></textarea></label>
        <p id="body-limit" hidden>Up to 4 KiB of UTF-8 JSON. Edits stay in this tab until reload.</p>
        <div class="request-buttons"><button type="submit">Run request</button><button type="button" hidden>Restore example</button></div>
      </form>
      <output aria-live="polite"></output><samp></samp>
    </details>
    <div id="app"><noscript>Enable JavaScript and WebAssembly to run the local router and SQLite database.
      <a href="../../docs/dispatch-app.html">Read the Dispatch guide</a> for examples you can run from a terminal.</noscript></div>`;
  writeFileSync(new URL('index.html', dir), renderDocument(page, body));
}
