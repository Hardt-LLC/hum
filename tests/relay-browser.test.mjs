import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

test('desktop and mobile participants exchange updates and recover a paused feed without losing a draft', async t => {
  const pageScript = fileURLToPath(new URL('../examples/relay/app.js', import.meta.url));
  const base = await serve(t, 'relay', undefined, {pageScript});
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const desktop = await browser.newPage(), mobile = await browser.newPage({viewport: {width: 375, height: 812}});
  const errors = [];
  for (const page of [desktop, mobile]) {
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.getByText('Live', {exact: true}).waitFor();
  }
  const send = async (page, body) => {
    await page.getByLabel('Message').fill(body);
    await page.getByRole('button', {name: 'Post update'}).click();
    await page.getByText(body, {exact: true}).waitFor();
  };
  const first = 'Schedule <mark> & hold.';
  await desktop.getByLabel('Type of update').selectOption('Decision');
  await send(desktop, first);
  await mobile.getByText(first, {exact: true}).waitFor();
  assert.equal(await mobile.getByRole('listitem').filter({hasText: first}).getByText('Decision').count(), 1);
  assert.equal(await mobile.locator('mark').count(), 0);

  const field = mobile.getByLabel('Message'), post = mobile.getByRole('button', {name: 'Post update'});
  await field.fill('é'.repeat(161));
  assert.ok(await post.isDisabled());
  await field.fill('Hold this draft');
  await mobile.getByRole('button', {name: 'Pause live updates'}).click();
  assert.ok(await post.isDisabled());
  await send(desktop, 'Sent during the pause');
  assert.equal(await mobile.getByText('Sent during the pause').count(), 0);
  // Hold a real history response in transit; a newer socket frame must not be
  // overwritten when that older snapshot arrives.
  const snapshot = Promise.withResolvers(), release = Promise.withResolvers();
  await mobile.route('**/history', async route => {
    try {
      const response = await route.fetch();
      snapshot.resolve();
      await release.promise;
      await route.fulfill({response});
    } catch (error) { snapshot.reject(error); throw error; }
  }, {times: 1});
  const reopened = Promise.all([mobile.waitForEvent('websocket'), mobile.waitForRequest('**/history')]);
  await mobile.getByRole('button', {name: 'Reconnect'}).click();
  try {
    const [ws] = await reopened;
    await snapshot.promise;
    const arrived = ws.waitForEvent('framereceived', frame => JSON.parse(frame.payload).entry.body === 'Newer than the snapshot');
    await send(desktop, 'Newer than the snapshot');
    await arrived;
  } finally { release.resolve(); }
  await mobile.getByText('Sent during the pause').waitFor();
  await mobile.getByText('Newer than the snapshot').waitFor();
  assert.equal(await field.inputValue(), 'Hold this draft');
  await post.click();
  await desktop.getByText('Hold this draft', {exact: true}).waitFor();
  await mobile.getByRole('listitem').filter({hasText: 'Hold this draft'}).waitFor();
  assert.equal(await desktop.getByRole('listitem').count(), 4);
  assert.equal(await mobile.getByRole('listitem').count(), 4);
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  const reader = await browser.newPage({javaScriptEnabled: false});
  await reader.goto(base);
  await reader.getByText(first, {exact: true}).waitFor();
  assert.equal(await reader.locator('mark').count(), 0);
  assert.ok(await reader.getByRole('button', {name: 'Post update'}).isDisabled());
  // The server accepts an update, but the sender loses the echo. Editing
  // a new draft during that window must not erase either piece of text.
  const sender = await browser.newPage();
  sender.setDefaultTimeout(6000);
  await sender.routeWebSocket('**/socket', ws => ws.connectToServer().onMessage(() => {}));
  await sender.goto(base);
  await sender.getByText('Live', {exact:true}).waitFor();
  const draft = sender.getByLabel('Message');
  await draft.fill('Unconfirmed note');
  await sender.getByRole('button', {name:'Post update'}).click();
  await desktop.getByText('Unconfirmed note', {exact:true}).waitFor();
  await draft.fill('Another note');
  await sender.getByRole('button', {name:'Pause live updates'}).click();
  assert.match(await sender.locator('#feedback').textContent(), /Unconfirmed note/);
  await sender.getByRole('button', {name:'Reconnect'}).click();
  await sender.getByRole('listitem').filter({hasText:'Unconfirmed note'}).waitFor();
  assert.equal(await draft.inputValue(), 'Another note');
  assert.equal(await desktop.getByText('Unconfirmed note', {exact:true}).count(), 1);
  assert.deepEqual(errors, []);
});
