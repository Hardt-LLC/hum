import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

async function desk(t, log) {
  const browser = await chromium.launch({ channel: process.env.HUM_BROWSER });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(await serve(t, 'desk', log));
  await page.getByRole('heading', { name: 'Release checklist' }).waitFor();
  return page;
}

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
