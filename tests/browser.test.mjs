import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

async function desk(t, log, hash = '') {
  const browser = await chromium.launch({ channel: process.env.HUM_BROWSER });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(`${await serve(t, 'desk', log)}/${hash}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  return page;
}

test('native HTML forms edit the JSON API without JavaScript or a live document', async t => {
  const base = await serve(t, 'server');
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 375, height: 812}});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  const field = page.getByRole('textbox', {name: 'New task'});
  await field.fill('   ');
  await field.press('Enter');
  await page.getByRole('alert').waitFor();
  const title = 'Review <mark> & 100%' + '𐐷'.repeat(51);
  await field.fill(title);
  await field.press('Enter');
  await page.getByText(title, {exact: true}).waitFor();
  assert.equal(await page.locator('mark').count(), 0);
  await page.getByRole('button', {name: `Complete ${title}`}).click();
  await page.getByRole('button', {name: `Reopen ${title}`}).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const tasks = await (await page.request.get(`${base}/api/tasks?state=done`)).json();
  assert.deepEqual(tasks.at(-1), {id: 3, title, done: true});
  await page.getByRole('link', {name: 'API reference'}).click();
  await page.getByRole('link', {name: 'GET /api/tasks', exact: true}).click();
  const list = page.getByRole('article');
  const schema = list.getByText('application/json schema', {exact: true}).first();
  await schema.focus();
  await page.keyboard.press('Enter');
  const description = await list.innerText();
  assert.match(description, /array[\s\S]*object/);
  assert.match(description, /id\s+required\s+integer\s+0 to 4294967295/);
  assert.match(description, /done\s+required\s+boolean/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('link', {name: 'OpenAPI JSON'}).click();
  assert.ok(JSON.parse(await page.locator('body').innerText()).paths['/api/tasks/{id}'].patch);
});

test('API filters and bookmarked write operations are read-only with scripts off', async t => {
  const base = await serve(t, 'server');
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 320, height: 640}});
  page.setDefaultTimeout(6000);
  const unexpected = [];
  page.on('request', req => {
    const {pathname} = new URL(req.url());
    if (req.method() !== 'GET' || (req.isNavigationRequest() && pathname !== '/docs')) {
      unexpected.push(`${req.method()} ${pathname}`);
    }
  });
  await page.goto(base + '/docs');
  await page.getByLabel('Method', {exact: true}).selectOption('PATCH');
  await page.getByRole('button', {name: 'Browse'}).click();
  const operations = page.getByRole('navigation', {name: 'Operations'});
  assert.deepEqual(await operations.getByRole('link').allTextContents(), ['PATCH /api/tasks/{id}']);
  await operations.getByRole('link').click();
  const bookmark = new URL(page.url());
  assert.equal(bookmark.searchParams.get('method'), 'PATCH');
  assert.equal(bookmark.searchParams.get('path'), '/api/tasks/{id}');
  await page.reload();
  await page.getByRole('heading', {name: 'PATCH /api/tasks/{id}', exact: true}).waitFor();
  const article = await page.getByRole('article').innerText();
  assert.match(article, /id · path \(required\)[\s\S]*integer 0 to 4294967295/);
  assert.match(article, /done\s+required\s+boolean/);
  assert.doesNotMatch(article, /Create a task/);
  await page.getByRole('link', {name: 'All operations'}).click();
  await page.getByLabel('Path', {exact: true}).selectOption('/api/tasks');
  await page.getByLabel('Method', {exact: true}).selectOption('PATCH');
  await page.getByRole('button', {name: 'Browse'}).click();
  await page.getByText('No matching operations.', {exact: true}).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(base + '/docs?path=private-marker');
  assert.doesNotMatch(await page.content(), /private-marker/);
  assert.deepEqual(unexpected, []);
});

test('Dispatch works without client JavaScript and keeps a rejected handoff editable', async t => {
  const base = await serve(t, 'dispatch');
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 375, height: 812}});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  const input = page.getByLabel('Handoff note');
  await input.fill('   ');
  await page.getByRole('button', {name: 'Add note'}).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await input.inputValue(), '   ');
  const draft = 'Review <mark> & ' + '𐐷'.repeat(62);
  await input.fill(draft);
  await page.getByRole('button', {name: 'Add note'}).click();
  const row = page.getByRole('listitem').filter({hasText: draft});
  await row.getByRole('button', {name: 'Resolve'}).click();
  await row.getByRole('button', {name: 'Reopen'}).waitFor();
  assert.equal(await page.locator('mark').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await row.getByRole('button', {name: 'Remove'}).click();
  await row.waitFor({state: 'detached'});
  await page.getByRole('link', {name: 'View JSON'}).click();
  assert.ok(!JSON.parse(await page.locator('body').innerText()).some(note => note.body === draft));
});

test('a browser multipart form preserves arbitrary bytes and a Unicode file name without scripts', async t => {
  const uploadDir = mkdtempSync(join(tmpdir(), 'hum-browser-upload-'));
  t.after(() => rmSync(uploadDir, {recursive: true, force: true}));
  const base = await serve(t, 'gateway', undefined, {uploadDir});
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 375, height: 812}});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  const file = {name: 'café.bin', buffer: Buffer.from([0, 255, 13, 10, 42]), mimeType: 'application/octet-stream'};
  await page.getByLabel('File to upload').setInputFiles(file);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const receipt = page.waitForResponse(base + '/files');
  await page.getByRole('button', {name: 'Upload file'}).click();
  const result = await (await receipt).json();
  assert.equal(result.name, file.name);
  assert.deepEqual(await (await page.request.get(`${base}/files/${result.id}`)).body(), file.buffer);
});

test('browser sign-in, a protected native form and sign-out need no scripts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-sign-in-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'sam', keys], {encoding: 'utf8'}).trim();
  const base = await serve(t, 'server', undefined, {keys});
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 375, height: 812}});
  page.setDefaultTimeout(6000);
  await page.goto(base);
  const field = page.getByLabel('Access key');
  await field.fill('incorrect');
  await page.getByRole('button', {name: 'Sign in'}).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(), '');
  await field.fill(key);
  await page.getByRole('button', {name: 'Sign in'}).click();
  await page.getByText('Signed in as sam').waitFor();
  const {hostname, port} = new URL(page.url());
  assert.equal(hostname, `hum-${port}.localhost`);
  assert.equal((await page.context().cookies(base)).length, 0);
  assert.equal((await page.context().cookies(page.url())).length, 1);
  const task = page.getByRole('textbox', {name: 'New task'});
  await task.fill('Private review');
  await task.press('Enter');
  await page.getByText('Private review', {exact: true}).waitFor();
  await page.getByRole('button', {name: 'Sign out'}).click();
  await field.waitFor();
  assert.equal((await page.context().cookies(page.url())).length, 0);
  assert.equal((await page.request.get(`${base}/api/tasks`)).status(), 401);
});

// Hold only the first real request. Following clicks still use the old DOM.
async function holdEvent(page) {
  const { promise, resolve } = Promise.withResolvers();
  await page.route('**/_hum', async route => {
    await promise;
    await route.continue();
  }, { times: 1 });
  return resolve;
}

test('reordering preserves an edited node, unsaved text and native disclosure state', async t => {
  const page = await desk(t);
  await page.locator('summary').click();
  await page.locator('.tasks .rename').first().click();
  const editor = await page.locator('.edit input').elementHandle();
  await editor.fill('Unsaved edits');
  await page.locator('.reverse').click();
  await page.locator('.tasks li:last-child .edit').waitFor();
  assert.ok(await editor.evaluate(el => el.isConnected));
  assert.equal(await editor.inputValue(), 'Unsaved edits');
  assert.ok(await page.locator('details').evaluate(el => el.open));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('a delayed submit cannot erase the next draft or interpret text as markup', async t => {
  const page = await desk(t);
  const release = await holdEvent(page);
  const field = page.getByRole('textbox', { name: 'New task' });
  const title = 'Draft — <b>title</b> & 100%';
  await field.fill(title);
  await field.press('Enter');
  await field.fill('Next draft');
  release();
  await page.getByText(title, { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'Next draft');
  assert.ok(await field.evaluate(el => el === document.activeElement));
  assert.equal(await page.locator('.tasks b').count(), 0);
});

test('history changes the visible tasks, not the document or its edits', async t => {
  const page = await desk(t);
  const root = page.locator('#hum-root');
  const token = await root.getAttribute('data-hum-session');
  const field = page.getByRole('textbox', { name: 'New task' });
  await field.fill('Keep across history');
  await field.press('Enter');
  await page.getByText('Keep across history', { exact: true }).waitFor();
  await page.getByRole('link', { name: /^Done/ }).click();
  await page.locator('nav a[aria-current="page"][href="#/?state=done"]').waitFor();
  assert.equal(new URL(page.url()).hash, '#/?state=done');
  assert.equal(await page.locator('.tasks label').count(), 2);
  await page.getByRole('link', { name: 'Open task 4', exact: true }).click();
  await page.getByRole('heading', { name: 'Task #4' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/tasks/4');
  assert.deepEqual(await page.locator('.tasks label').allTextContents(), ['Render the first view in Rattle']);
  await page.goBack();
  await page.locator('nav a[href="#/?state=done"][aria-current]').waitFor();
  await page.goBack();
  await page.getByText('Keep across history', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  await page.goForward();
  await page.locator('nav a[href="#/?state=done"][aria-current]').waitFor();
  assert.equal(await root.getAttribute('data-hum-session'), token);
});

test('an initial route is applied once; ordinary anchors never reach the worker', async t => {
  const page = await desk(t, undefined, '#/tasks/%32');
  await page.getByRole('heading', { name: 'Task #2' }).waitFor();
  const sent = [];
  page.on('request', request => {
    if (request.url().endsWith('/_hum')) sent.push(request.postDataJSON());
  });
  const url = page.url().split('#')[0];
  await page.goto(url + '#notes');
  await page.goto(url + '#');
  await page.getByRole('link', { name: /^Open\s*3/ }).click();
  await page.locator('nav a[href="#/?state=open"][aria-current]').waitFor();
  assert.deepEqual(sent.map(({revision, kind, fields}) => ({revision, kind, fields})), [
    {revision: '1', kind: 'navigate', fields: [['url', '/?state=open']]},
  ]);
});

test('an unreachable host restores the displayed route so the same link works again', async t => {
  const page = await desk(t, undefined, '#/tasks/2');
  await page.getByRole('heading', { name: 'Task #2' }).waitFor();
  const done = page.getByRole('link', { name: /^Done/ });
  await page.context().setOffline(true);
  await done.click();
  await page.getByRole('button', { name: 'Reload' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/tasks/2');
  assert.equal(await page.locator('h1').textContent(), 'Task #2');
  await page.context().setOffline(false);
  await done.focus();
  await done.press('Enter');
  await page.locator('nav a[href="#/?state=done"][aria-current]').waitFor();
  assert.equal(new URL(page.url()).hash, '#/?state=done');
  assert.equal(await page.locator('#hum-root').getAttribute('data-hum-revision'), '2');
  assert.ok(await done.evaluate(link => link === document.activeElement));
});

test('a filter follows an in-flight edit and cannot replay it', async t => {
  const page = await desk(t);
  const release = await holdEvent(page);
  const input = page.locator('.add input');
  await input.fill('One submission');
  await Promise.all([page.waitForRequest('**/_hum'), input.press('Enter')]);
  await page.getByRole('link', { name: /^Open\s*3/ }).click();
  await page.waitForURL('**/#/?state=open');
  release();
  await page.locator('nav a[href="#/?state=open"][aria-current]').waitFor();
  assert.equal(await page.getByText('One submission', { exact: true }).count(), 1);
  assert.equal(await page.locator('#hum-root').getAttribute('data-hum-revision'), '2');
});

test('validation keeps an invalid draft and resets only the corrected submission', async t => {
  const page = await desk(t);
  const field = page.locator('.add input');
  await field.fill('   ');
  await page.getByRole('button', { name: '+ Add' }).click();
  await page.locator('.add [role=alert]').waitFor();
  assert.equal(await field.inputValue(), '   ');
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.equal(await field.getAttribute('aria-describedby'), await page.locator('.add [role=alert]').getAttribute('id'));
  await field.fill('  Corrected  ');
  await field.press('Enter');
  await page.getByText('Corrected', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await field.getAttribute('aria-invalid'), null);
  assert.equal(await page.getByRole('alert').count(), 0);
});

test('a queued delete follows its keyed row, not the old slot number', async t => {
  const page = await desk(t);
  const release = await holdEvent(page);
  const rows = page.locator('.tasks label');
  const initial = await rows.allTextContents();
  await page.locator('.reverse').click();
  await page.locator('.tasks .remove').first().click();
  release();
  await page.locator('#hum-root[data-hum-revision="2"]').waitFor();
  assert.deepEqual(await rows.allTextContents(), initial.slice(1).reverse());
});

test('leaving a document retires its worker rather than reusing it on reload', {timeout: 15000}, async t => {
  // A keepalive response outlives the page's network observer. Wait for the
  // host to complete the POST before trying the old token on the wire.
  const closed = Promise.withResolvers();
  const page = await desk(t, entry => {
    if (entry.route === '/_hum/close') closed.resolve(entry.status);
  });
  const url = page.url();
  const token = await page.locator('#hum-root').getAttribute('data-hum-session');
  await page.reload();
  assert.equal(await closed.promise, 204);
  const old = await page.request.post(`${url}_hum`, {
    headers: {'X-Hum-Session': token}, data: {revision: '0', slot: 0, kind: 'submit', fields: []},
  });
  assert.equal(old.status(), 410);
  await page.locator('.reverse').click();
  await page.locator('#hum-root[data-hum-revision="1"]').waitFor();
});
