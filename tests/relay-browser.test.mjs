import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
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
  await mobile.context().setOffline(true);
  await mobile.context().setOffline(false);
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
  let sever;
  await sender.routeWebSocket('**/socket', ws => {
    const server = ws.connectToServer();
    server.onMessage(() => {});
    sever = () => Promise.all([ws.close({code: 4001}), server.close({code: 4001})]);
  });
  await sender.goto(base);
  await sender.getByText('Live', {exact:true}).waitFor();
  const draft = sender.getByLabel('Message');
  await draft.fill('Unconfirmed note');
  await sender.getByRole('button', {name:'Post update'}).click();
  await desktop.getByText('Unconfirmed note', {exact:true}).waitFor();
  await draft.fill('Another note');
  await sever(); // No manual reconnect; no second submission on the new connection.
  await sender.getByRole('listitem').filter({hasText:'Unconfirmed note'}).waitFor();
  assert.match(await sender.locator('#feedback').textContent(), /Unconfirmed note/);
  assert.equal(await draft.inputValue(), 'Another note');
  assert.equal(await desktop.getByText('Unconfirmed note', {exact:true}).count(), 1);
  assert.deepEqual(errors, []);
});

test('a proxy without upgrades admits HTTP writers and an interrupted SSE reader catches up across a retention gap', async t => {
  let base = await serve(t, 'relay', undefined, {pageScript: fileURLToPath(new URL('../examples/relay/app.js', import.meta.url))});
  const release = Promise.withResolvers();
  let feed, upstreamFeed, hold = false, loseConfirmation = false;
  const proxy = createServer(async (req, res) => {
    if (req.url === '/events' && req.method === 'GET' && hold) await release.promise;
    if (res.destroyed) return;
    const headers = {...req.headers, host: new URL(base).host};
    if (headers.origin === `http://${req.headers.host}`) headers.origin = base;
    const upstream = request(base + req.url, {method: req.method, headers}, reply => {
      if (req.url === '/events' && req.method === 'GET') { feed = res; upstreamFeed = reply; }
      if (loseConfirmation && req.url === '/socket' && req.method === 'POST') {
        reply.resume(); res.destroy(); return; // The real server has already committed the write.
      }
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', () => res.destroy()).pipe(res);
    });
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { release.resolve(); proxy.closeAllConnections(); return new Promise(resolve => proxy.close(resolve)); });
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(`http://127.0.0.1:${proxy.address().port}`);
  await page.getByText('Live', {exact: true}).waitFor();
  const field = page.getByLabel('Message');
  await field.fill('First HTTP update');
  await page.getByRole('button', {name:'Post update'}).click();
  await page.getByRole('listitem').filter({hasText:'First HTTP update'}).waitFor();
  assert.equal(await field.inputValue(), '');
  await field.fill('Keep while disconnected');
  hold = true;
  feed.destroy();
  try {
    for (let id = 2; id <= 27; id++) {
      const response = await fetch(base + '/socket', {method:'POST', headers:{'Content-Type':'text/plain'},
        body: JSON.stringify({kind:'Note', body:`Update ${id}`, tag:id.toString(16).padStart(32,'0')})});
      assert.equal(response.status, 204);
    }
  } finally { release.resolve(); }
  await page.getByText('Update 27', {exact:true}).waitFor();
  assert.equal(await field.inputValue(), 'Keep while disconnected');
  assert.deepEqual(await page.getByRole('listitem').evaluateAll(rows => rows.map(row => row.value)), Array.from({length:24}, (_, i) => 27 - i));
  assert.match(await page.locator('#connection-note').textContent(), /no longer retained/i);
  // Neither the echo nor the HTTP response makes it back to this sender.
  upstreamFeed.pause();
  loseConfirmation = true;
  await field.fill('Unconfirmed HTTP post');
  await page.getByRole('button', {name:'Post update'}).click();
  await page.getByRole('listitem').filter({hasText:'Unconfirmed HTTP post'}).waitFor();
  assert.equal(await field.inputValue(), 'Unconfirmed HTTP post');
  assert.match(await page.locator('#feedback').textContent(), /No confirmation/);
  const retained = await (await fetch(base + '/history')).json();
  assert.deepEqual(retained.filter(e => e.body === 'Unconfirmed HTTP post').map(e => e.id), [28]);

  // A buffering proxy can acknowledge HTTP and keep the SSE connection open
  // without forwarding any data. Recover from history without a second POST.
  loseConfirmation = false;
  upstreamFeed.pause();
  await field.fill('Accepted without an echo');
  await page.getByRole('button', {name:'Post update'}).click();
  await page.getByText('Update accepted.', {exact:true}).waitFor();
  await field.fill('Keep the next draft');
  await page.getByRole('listitem').filter({hasText:'Accepted without an echo'}).waitFor();
  assert.equal(await field.inputValue(), 'Keep the next draft');
  const after = await (await fetch(base + '/history')).json();
  assert.deepEqual(after.filter(e => e.body === 'Accepted without an echo').map(e => e.id), [29]);

  // Route a reconnect to a fresh, empty in-memory worker.
  await page.getByRole('button', {name:'Pause live updates'}).click();
  base = await serve(t, 'relay');
  await page.getByRole('button', {name:'Reconnect'}).click();
  await page.getByText('Live', {exact:true}).waitFor();
  assert.match(await page.locator('#connection-note').textContent(), /history was reset/i);
  assert.equal(await page.getByRole('listitem').count(), 0);
  assert.equal(await field.inputValue(), 'Keep the next draft');
});
