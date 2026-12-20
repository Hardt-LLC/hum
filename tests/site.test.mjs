import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { siteServer } from '../site/build.mjs';

test('a relative guide bundle includes a standalone starter even when tar changes directories', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dir = await mkdtemp(join(root, '.hum/guide-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  execFileSync(process.execPath, ['site/build.mjs', '--bundle', relative(root, dir)], {cwd: root});
  execFileSync('tar', ['-xzf', 'hum-starter.tar.gz'], {cwd: dir});
  const result = await readFile(join(dir, 'app/src/main.rt'), 'utf8');
  assert.equal(result, await readFile(join(root, 'examples/counter/src/main.rt'), 'utf8'));
});

test('the live-only guide cannot silently ignore an authentication configuration', () => {
  for (const key of ['HUM_KEYS', 'HUM_IDENTITY', 'HUM_ACCOUNTS', 'HUM_MAIL_DIR', 'HUM_REDIS', 'HUM_JOB_ROLE', 'HUM_WRITERS']) {
    assert.throws(() => execFileSync('./hum', ['serve', 'site', '0'], {
      env: {...process.env, [key]: 'missing'}, timeout: 3000, stdio: 'pipe',
    }), {status: 1});
  }
});

// Hold one request on its way to the real worker, not the response.
async function holdSearch(page, input, query) {
  const release = Promise.withResolvers();
  await page.route('**/_hum', async route => {
    await release.promise;
    await route.continue();
  }, {times: 1});
  await Promise.all([page.waitForRequest('**/_hum'), input.fill(query)]);
  return release.resolve;
}

test('the overview and guide are independent Hum sessions, including a delayed search', async t => {
  const server = siteServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.drain());
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 375, height: 812}});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base);
  const root = page.locator('#hum-root');
  const home = await root.getAttribute('data-hum-session');
  assert.ok(home);
  await page.getByRole('tab', {name: 'Model'}).press('ArrowRight');
  await page.getByRole('tab', {name: 'Update', selected: true}).waitFor();
  assert.match(await page.getByRole('tabpanel').innerText(), /saturating_add/);
  assert.equal(await root.getAttribute('data-hum-revision'), '1');

  await page.getByRole('navigation', {name: 'Main'}).getByRole('link', {name: 'Docs'}).click();
  await page.getByRole('heading', {name: 'Quickstart'}).waitFor();
  assert.notEqual(await root.getAttribute('data-hum-session'), home);
  await page.keyboard.press('/');
  const search = page.getByRole('textbox', {name: 'Search docs'});
  await search.fill('not-an-existing-topic');
  await page.getByText(/No results/).waitFor();
  const release = await holdSearch(page, search, 'revision');
  await search.fill('RESET_ON_SUBMIT');
  await search.press('Enter');
  release();
  await page.waitForURL(`${base}/docs/events.html#reset`);
  await page.getByRole('heading', {name: 'Keep the next draft'}).waitFor();
  await page.locator('summary').click();
  await page.getByRole('link', {name: 'Your first app'}).click();
  const source = await readFile('examples/counter/src/main.rt', 'utf8');
  assert.equal(await page.locator('.source code').textContent(), source.trimEnd());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // An expired session must not follow the first link from the previous results.
  const current = page.url();
  await page.keyboard.press('/');
  const close = await page.request.post(`${base}/_hum/close`, {
    headers: {'X-Hum-Session': await root.getAttribute('data-hum-session')},
  });
  assert.equal(close.status(), 204);
  const expire = await holdSearch(page, search, 'draft');
  await search.press('Enter');
  expire();
  await page.getByRole('button', {name: 'Reload'}).waitFor();
  assert.equal(page.url(), current);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(errors, []);
});
