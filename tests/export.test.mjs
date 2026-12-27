import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { chromium } from 'playwright';

const prefix = '/preview/hum/';
const releases = new URL('../.hum/site/', import.meta.url);
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.webp': 'image/webp', '.mp4': 'video/mp4',
  '.wasm': 'application/wasm', '.elf': 'application/octet-stream',
};

async function serve(t) {
  const violations = [];
  const fixture = { missing: null, hold: null };
  const server = createServer(async (req, res) => {
    // Chromium uses this same listener as a denying proxy for non-loopback
    // traffic. This covers worker requests even without a page event.
    if (req.method !== 'GET' || !req.url.startsWith('/')) {
      violations.push(`${req.method} ${req.url}`);
      return res.writeHead(403).end();
    }
    const path = req.url.split('?')[0];
    const match = path === prefix ? [path, '.', 'index.html'] : path.startsWith(prefix) &&
      /^(try\/(?:counter|desk|dispatch)|docs|assets)\/([\w.-]+)?$/.exec(path.slice(prefix.length));
    if (!match) return res.writeHead(404).end();
    const [, demo, file = 'index.html'] = match;
    const type = mime[extname(file)];
    if (!type || file === fixture.missing) return res.writeHead(404).end();
    if (file === 'app.elf' && fixture.hold) await fixture.hold();
    try {
      const data = await readFile(new URL(`${demo}/${file}`, releases));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(data);
    } catch (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    }
  });
  // Deny every tunnel. Chrome also uses this proxy for its own search and
  // autofill services, so attribute requests to the app in the context below.
  server.on('connect', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return Object.assign(fixture, { origin: `http://127.0.0.1:${server.address().port}`, violations });
}

function revision(page, n) {
  return page.locator(`#hum-root[data-hum-revision="${n}"]`).waitFor();
}

test('real Hum exports under a deployment prefix', async t => {
  const site = await serve(t);
  const browser = await chromium.launch({ channel: process.env.HUM_BROWSER });
  const workerDownloads = new Set();
  t.after(() => browser.close());

  async function open(t, demo, { clock = false, hash = '', javaScriptEnabled = true } = {}) {
    const context = await browser.newContext({
      javaScriptEnabled,
      viewport: { width: 375, height: 812 }, isMobile: true,
      proxy: { server: site.origin, bypass: new URL(site.origin).host },
    });
    t.after(() => context.close());
    context.on('request', req => {
      const url = new URL(req.url());
      if (req.method() !== 'GET' || (/^(https?|wss?):$/.test(url.protocol) && url.origin !== site.origin)) {
        site.violations.push(`${req.method()} ${url}`);
      }
      if (url.pathname.endsWith('/app.elf') || url.pathname.endsWith('/emu.wasm')) {
        workerDownloads.add(url.pathname);
      }
    });
    await context.routeWebSocket('**/*', socket => {
      site.violations.push(`WebSocket ${socket.url()}`);
      return socket.close();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    if (clock) await page.clock.install();
    await page.goto(`${site.origin}${prefix}${demo ? demo + '/' : ''}${hash}`);
    return page;
  }

  await t.test('the inbox film is opt-in and closing it returns to the same page', async t => {
    const page = await open(t, '');
    const watch = page.getByRole('link', {name: /Watch the demo/});
    const film = `${site.origin}${prefix}assets/inbox.mp4`;
    assert.equal(await watch.evaluate(link => link.href), film);
    assert.equal(await page.evaluate(url => performance.getEntriesByName(url).length, film), 0);
    await watch.press('Enter');
    const dialog = page.getByRole('dialog', {name: 'Team inbox demo'});
    const video = dialog.locator('video');
    assert.equal(await video.evaluate(el => el.src), film);
    if (await video.evaluate(el => el.canPlayType('video/mp4; codecs="avc1.640020"'))) {
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0);
      assert.equal(await video.evaluate(el => el.duration), 60);
    }
    const download = page.waitForEvent('download');
    await dialog.getByRole('link', {name: 'Download MP4'}).click();
    const movie = await download;
    assert.equal(await movie.failure(), null);
    assert.equal(movie.suggestedFilename(), 'inbox.mp4');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});
    assert.ok(await watch.evaluate(el => el === document.activeElement));
    await page.getByRole('link', {name: 'Try the same check'}).click();
    await page.waitForURL(`${site.origin}${prefix}docs/triage.html#compare`);
  });

  await t.test('a loaded guide can search other chapters offline and navigate under the deployment prefix', async t => {
    const page = await open(t, 'docs');
    await page.context().setOffline(true);
    await page.keyboard.press('/');
    const search = page.getByRole('textbox', {name: 'Search docs'});
    const results = page.getByRole('navigation', {name: 'Search results'}).getByRole('link');
    await search.fill('not-an-existing-topic');
    assert.equal(await results.count(), 0);
    await search.fill('live_draft');
    assert.equal(await results.first().getAttribute('href'), './views.html#live-drafts');
    await search.fill('RESET_ON_SUBMIT');
    assert.equal(await results.first().getAttribute('href'), './events.html#reset');
    await page.context().setOffline(false);
    await search.press('Enter');
    await page.waitForURL(`${site.origin}${prefix}docs/events.html#reset`);
    await page.getByRole('heading', {name: 'Keep the next draft'}).waitFor();
  });

  await t.test('counter keeps updating its rendered revision offline', async t => {
    const page = await open(t, 'try/counter');
    const output = page.locator('#hum-root output');
    const add = page.getByRole('button', { name: 'Add one', exact: true });
    await revision(page, 0);
    assert.equal(await output.textContent(), '0');
    await add.click();
    await revision(page, 1);
    assert.equal(await output.textContent(), '1');
    await page.context().setOffline(true);
    await add.click();
    await revision(page, 2);
    assert.equal(await output.textContent(), '2');
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await revision(page, 3);
    assert.equal(await output.textContent(), '0');
  });

  await t.test('mobile desk moves an unsaved edit and submits literal text', async t => {
    const page = await open(t, 'try/desk');
    await revision(page, 0);
    const rows = page.locator('.tasks > li');
    const titles = rows.locator('label span');
    await titles.first().waitFor();
    const before = await titles.allTextContents();
    await rows.first().getByRole('button', { name: /^Edit / }).click();
    const editor = page.getByRole('textbox', { name: 'Edit task title' });
    await editor.fill('Keep this draft');
    await page.getByRole('button', { name: /Reverse order/ }).click();
    await revision(page, 2);
    assert.equal(await rows.last().getByRole('textbox').inputValue(), 'Keep this draft');
    await rows.last().getByRole('button', { name: 'Save' }).click();
    await revision(page, 3);
    assert.deepEqual(await titles.allTextContents(), [...before.slice(1).reverse(), 'Keep this draft']);

    const title = 'Literal %0A — 雪 <b>not markup</b> & café';
    const field = page.getByRole('textbox', { name: 'New task' });
    await field.fill(title);
    await field.press('Enter');
    await revision(page, 4);
    assert.equal(await titles.last().textContent(), title);
    assert.equal(await rows.locator('b').count(), 0);
    assert.ok(await page.evaluate(() => innerWidth === 375 && document.documentElement.scrollWidth <= innerWidth));
  });

  await t.test('a deep link can be edited offline and reached again through history', async t => {
    const page = await open(t, 'try/desk', { hash: '#/tasks/2' });
    await page.getByRole('heading', { name: 'Task #2' }).waitFor();
    await page.context().setOffline(true);
    await page.getByRole('button', { name: /^Edit / }).click();
    const field = page.getByRole('textbox', { name: 'Edit task title' });
    await field.fill('x'.repeat(101));
    await field.press('Enter');
    await page.locator('.edit [role=alert]').waitFor();
    assert.equal(await field.inputValue(), 'x'.repeat(101));
    await field.fill('Still local');
    await field.press('Enter');
    await page.getByText('Still local', { exact: true }).waitFor();
    await page.getByRole('link', { name: /^All/ }).click();
    await page.locator('nav a[href="#/"][aria-current]').waitFor();
    assert.equal(await page.locator('.tasks label').count(), 5);
    await page.goBack();
    await page.getByRole('heading', { name: 'Task #2' }).waitFor();
    assert.deepEqual(await page.locator('.tasks label').allTextContents(), ['Still local']);
    await page.getByRole('button', { name: 'Delete Still local' }).click();
    await page.getByText('Task not found', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Show all tasks' }).click();
    await page.locator('nav a[href="#/"][aria-current]').waitFor();
    assert.equal(await page.locator('.tasks label').count(), 4);
  });

  await t.test('Dispatch runs its Rattle SQL router and API offline without sharing notes between tabs', async t => {
    const page = await open(t, 'try/dispatch');
    const input = page.getByLabel('Handoff note');
    await input.waitFor();
    await page.context().setOffline(true);
    const body = 'Browser only: 5% <script> & 雪';
    await input.fill(body);
    await page.getByRole('button', {name: 'Add note'}).click();
    const row = page.getByRole('listitem').filter({hasText: body});
    await row.getByRole('button', {name: 'Resolve'}).click();
    await row.getByRole('button', {name: 'Reopen'}).waitFor();
    await page.getByRole('link', {name: 'View JSON'}).click();
    const notes = JSON.parse(await page.locator('pre').innerText());
    assert.equal(notes.find(note => note.body === body).status, 'resolved');
    await page.goBack();
    await row.getByRole('button', {name: 'Reopen'}).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const other = await open(t, 'try/dispatch');
    await other.getByLabel('Handoff note').waitFor();
    assert.equal(await other.getByText(body, {exact: true}).count(), 0);
  });

  await t.test('the offline API lesson shows a real rollback and a committed retry without replacing a draft', async t => {
    const page = await open(t, 'try/dispatch');
    const draft = page.getByLabel('Handoff note');
    await draft.fill('Keep editing');
    await page.context().setOffline(true);
    await page.getByText('Try the JSON API', {exact:true}).click();
    const lesson = page.locator('#lesson');
    const body = 'Check <locks> 100% · 雪';
    const input = lesson.getByLabel('Example note');
    await input.fill('  ');
    await lesson.getByRole('button', {name:'Create a note'}).click();
    await lesson.getByText(/422 .*body/).waitFor();
    await input.fill(body);
    await lesson.getByRole('button', {name:'Create a note'}).click();
    await lesson.getByText(/201 .*#4.*open/).waitFor();
    const row = page.getByRole('listitem').filter({hasText:body});
    await row.getByRole('button', {name:'Resolve', exact:true}).waitFor();
    await lesson.getByRole('button', {name:'Try both changes'}).click();
    await lesson.getByText(/409 .*#4.*open/).waitFor();
    await row.getByRole('button', {name:'Resolve', exact:true}).waitFor();
    await lesson.getByRole('button', {name:'Resolve this note'}).click();
    await lesson.getByText(/204 .*#4.*resolved/).waitFor();
    await row.getByRole('button', {name:'Reopen'}).waitFor();
    assert.equal(await draft.inputValue(), 'Keep editing');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', {name:'View JSON'}).click();
    const notes = JSON.parse(await page.locator('pre').innerText());
    assert.deepEqual(notes.filter(n => n.body === body), [{id:4, body, author:null, status:'resolved'}]);
  });

  await t.test('the offline API console edits the real board and keeps request and handoff drafts', async t => {
    const page = await open(t, 'try/dispatch');
    const draft = page.getByLabel('Handoff note');
    await draft.fill('Not submitted');
    await page.context().setOffline(true);
    await page.getByText('API console', {exact:true}).click();
    const panel = page.locator('#workbench');
    const method = panel.getByLabel('Method');
    const route = panel.getByLabel('Route');
    const editor = panel.getByLabel('JSON body');
    const run = async status => {
      await panel.getByRole('button', {name:'Run request'}).click();
      await panel.locator('output').filter({hasText:`HTTP ${status} ·`}).waitFor();
    };
    // Move focus in the same turn, before the real worker can answer.
    await panel.locator('form').evaluate(form => {
      form.requestSubmit();
      document.querySelector('#lesson summary').focus();
    });
    await panel.locator('output').filter({hasText:'HTTP 200 · GET'}).waitFor();
    assert.ok(await page.locator('#lesson summary').evaluate(el => el === document.activeElement));
    const response = panel.locator('samp');
    const body = 'Sensor <b>west</b> · 15%\n雪';
    const payload = JSON.stringify({body}, null, 2);
    await method.selectOption('POST');
    await editor.fill(payload);
    await run(201);
    const note = {id:4, body, author:null, status:'open'};
    assert.deepEqual(JSON.parse(await response.innerText()), note);
    const row = page.getByRole('listitem').filter({has: page.getByText(body.replace('\n', ' '), {exact:true})});
    await row.getByRole('button', {name:'Resolve', exact:true}).waitFor();
    assert.equal(await row.locator('b').count(), 0);
    await method.selectOption('PATCH');
    await editor.fill('[{"id":4,"status":"resolved"},{"id":99,"status":"resolved"}]');
    await run(409);
    assert.match(JSON.parse(await response.innerText()).error, /missing/i);
    await method.selectOption('GET');
    await run(200);
    assert.deepEqual(JSON.parse(await response.innerText()).find(n => n.id === 4), note);
    await route.selectOption('item');
    await panel.getByLabel('Note ID').fill('4');
    await method.selectOption('PATCH');
    await run(204);
    assert.equal(await response.innerText(), 'No response body.');
    await row.getByRole('button', {name:'Reopen'}).waitFor();
    await method.selectOption('DELETE');
    await run(204);
    await row.waitFor({state:'detached'});
    await route.selectOption('collection');
    await method.selectOption('POST');
    assert.equal(await editor.inputValue(), payload);
    await page.getByRole('link', {name:'View JSON'}).click();
    assert.equal(JSON.parse(await page.locator('#app pre').innerText()).some(n => n.id === 4), false);
    await page.goBack();
    assert.equal(await draft.inputValue(), 'Not submitted');
    assert.equal(await editor.inputValue(), payload);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });

  await t.test('bad offline requests are recoverable without sending a URL or reloading the database', async t => {
    const page = await open(t, 'try/dispatch');
    await page.getByLabel('Handoff note').waitFor();
    await page.context().setOffline(true);
    const traffic = [];
    page.context().on('request', req => traffic.push(req.url()));
    await page.getByText('API console', {exact:true}).click();
    const panel = page.locator('#workbench');
    const method = panel.getByLabel('Method');
    const route = panel.getByLabel('Route');
    const editor = panel.getByLabel('JSON body');
    const run = async expected => {
      await panel.getByRole('button', {name:'Run request'}).click();
      await panel.locator('output').filter({hasText:expected}).waitFor();
    };
    await route.selectOption('item');
    await panel.getByLabel('Note ID').fill('//no.test');
    await run(/Not sent.*note ID/i);
    await panel.getByLabel('Note ID').fill('2');
    await run('HTTP 405');
    assert.match(JSON.parse(await panel.locator('samp').innerText()).error, /method/i);
    await route.selectOption('collection');
    await method.selectOption('POST');
    await editor.fill('{"body":');
    await run('HTTP 400');
    assert.match(JSON.parse(await panel.locator('samp').innerText()).error, /JSON/);
    assert.equal(await editor.inputValue(), '{"body":');
    // A JS parse-and-stringify adapter would silently discard the first body.
    await editor.fill('{"body":"first","body":"second"}');
    await run('HTTP 400');
    await editor.fill('{"body":"Should not be saved"}'.padEnd(4200));
    await run(/Not sent.*4 KiB/);
    await editor.fill(JSON.stringify({body:'雪'.repeat(1500)}));
    await run(/Not sent.*4 KiB/);
    await panel.getByRole('button', {name:'Restore example'}).click();
    const {body} = JSON.parse(await editor.inputValue());
    await run('HTTP 201');
    assert.equal(JSON.parse(await panel.locator('samp').innerText()).id, 4, 'no invalid or truncated body was saved');
    await page.getByRole('listitem').getByText(body, {exact:true}).waitFor();
    assert.deepEqual(traffic, []);
  });

  await t.test('Dispatch without JavaScript explains how to use the app instead of offering inert controls', async t => {
    const page = await open(t, 'try/dispatch', {javaScriptEnabled:false});
    await page.getByRole('link', {name:'Read the Dispatch guide'}).waitFor();
    assert.equal(await page.getByRole('button', {name:'Run request'}).isVisible(), false);
  });

  await t.test('a rejected form can be corrected without losing the model', async t => {
    const page = await open(t, 'try/desk');
    const field = page.getByRole('textbox', { name: 'New task' });
    await field.fill('First edit');
    await field.press('Enter');
    await revision(page, 1);
    await field.fill('Invalid\0title');
    await field.press('Enter');
    await page.locator('#hum-error').waitFor();
    assert.equal(await field.inputValue(), 'Invalid\0title');
    await field.fill('Corrected title');
    await field.press('Enter');
    await revision(page, 2);
    const titles = await page.locator('.tasks label span').allTextContents();
    assert.deepEqual(titles.slice(-2), ['First edit', 'Corrected title']);
    assert.equal(await page.locator('#hum-error').isVisible(), false);
  });

  await t.test('a slow download does not consume the execution deadline', {timeout: 12000}, async t => {
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    site.hold = () => { started.resolve(); return resume.promise; };
    t.after(() => { site.hold = null; resume.resolve(); });
    const page = await open(t, 'try/counter', { clock: true });
    await started.promise;
    await page.clock.fastForward(31_000);
    resume.resolve();
    await revision(page, 0);
    await page.getByRole('button', { name: 'Add one' }).click();
    await revision(page, 1);
    assert.equal(await page.locator('#hum-root output').textContent(), '1');
  });

  for (const asset of ['app.elf', 'hum.js']) {
    await t.test(`missing ${asset} offers a working reload, not a stale counter`, async t => {
      site.missing = asset;
      const page = await open(t, 'try/counter');
      const alert = page.locator('#hum-error[role="alert"]');
      await alert.waitFor();
      for (const name of ['Add one', 'Reset']) {
        assert.equal(await page.getByRole('button', { name, exact: true, disabled: false }).count(), 0);
      }
      site.missing = null;
      await alert.getByRole('button', { name: /reload/i }).click();
      await alert.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Add one' }).click();
      await revision(page, 1);
      assert.equal(await page.locator('#hum-root output').textContent(), '1');
    });
  }

  // These requests originate in the dedicated worker, not the page. Fail
  // closed if the browser stops reporting worker traffic to the listener.
  for (const demo of ['desk', 'counter', 'dispatch']) {
    for (const file of ['app.elf', 'emu.wasm']) {
      assert.ok(workerDownloads.has(`${prefix}try/${demo}/${file}`), `unobserved worker request: ${demo}/${file}`);
    }
  }
  assert.deepEqual(site.violations, [], 'exports must never POST or contact another origin');
});
