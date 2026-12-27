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
  for (const key of ['HUM_KEYS', 'HUM_NATIVE_KEYS', 'HUM_NATIVE_SESSION_TTL', 'HUM_NATIVE_RATE_LIMIT', 'HUM_NATIVE_TIMING', 'HUM_NATIVE_SQLITE', 'HUM_NATIVE_LOGIN', 'HUM_S3', 'HUM_IDENTITY', 'HUM_AUTH_MODE', 'HUM_ACCOUNTS', 'HUM_MAIL_DIR', 'HUM_REDIS', 'HUM_JOB_ROLE', 'HUM_WRITERS', 'HUM_PAGE_SCRIPT', 'HUM_VISITS', 'HUM_TRUST_TRACEPARENT', 'HUM_PRE_DRAIN_MS', 'HUM_MIGRATIONS_COMPAT', 'HUM_NATIVE_PG_BURST']) {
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
  // The live guide retains its restrictive media policy and offers the file directly.
  const download = page.waitForEvent('download');
  await page.getByRole('link', {name: /Download the demo/}).click();
  const movie = await download;
  assert.equal(await movie.failure(), null);
  assert.equal(movie.suggestedFilename(), 'inbox.mp4');
  const gallery = page.getByRole('region', {name: 'Example gallery'});
  const article = name => gallery.getByRole('article', {name, exact: true});
  const searchExamples = gallery.getByRole('searchbox', {name: 'Search examples'});
  const demos = gallery.getByRole('button', {name: 'Browser demos'});
  await demos.press('Enter');
  assert.deepEqual(await gallery.getByRole('heading', {level: 3}).allTextContents(), ['Dispatch', 'Counter', 'Release checklist']);
  await searchExamples.fill('  WEBsocket  ');
  await gallery.getByText('No matching examples.').waitFor();
  await gallery.getByRole('button', {name: 'Local starters'}).click();
  await article('Relay').getByRole('link', {name: 'Guide'}).waitFor();
  assert.equal(await gallery.getByRole('article').count(), 1);
  assert.equal(await article('Relay').getByRole('link', {name: 'Browser demo'}).count(), 0);
  await page.getByRole('tab', {name: 'Model'}).press('ArrowRight');
  await page.getByRole('tab', {name: 'Update', selected: true}).waitFor();
  assert.match(await page.getByRole('tabpanel').innerText(), /saturating_add/);
  assert.equal(await root.getAttribute('data-hum-revision'), '1');
  assert.equal(await searchExamples.inputValue(), '  WEBsocket  ');
  assert.equal(await gallery.getByRole('article').count(), 1);
  await gallery.getByRole('button', {name: 'Reset filters'}).click();
  assert.ok(await searchExamples.evaluate(el => el === document.activeElement));
  await article('Records API').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  const plain = await browser.newPage({javaScriptEnabled: false});
  await plain.goto(`${base}/#examples`);
  const catalog = plain.getByRole('region', {name: 'Example gallery'});
  assert.equal(await catalog.getByRole('searchbox').count(), 0);
  assert.deepEqual(await catalog.getByRole('link', {name: 'Browser demo'}).evaluateAll(links => links.map(a => a.href)),
    ['dispatch', 'counter', 'desk'].map(app => `https://hardt-llc.github.io/hum/try/${app}/`));
  const projects = await mkdtemp(join(fileURLToPath(new URL('../.hum/', import.meta.url)), 'gallery-'));
  t.after(() => rm(projects, {recursive: true, force: true}));
  for (const entry of await catalog.getByRole('article').all()) {
    const starter = entry.getByRole('link', {name: 'Download starter'});
    if (!await starter.count()) continue;
    const [cli, verb, ...args] = (await entry.locator('code').innerText()).split(' ');
    const href = await starter.getAttribute('href');
    if (args[0] !== '--hosted') assert.match(href, /hum-native(?:-[a-z]+)?\.tar\.gz$/);
    else assert.doesNotMatch(href, /hum-native/);
    assert.equal(cli, 'hum');
    assert.equal(verb, 'new');
    assert.match(args.at(-1), /^[a-z][a-z-]*$/);
    execFileSync(fileURLToPath(new URL('../hum', import.meta.url)), [verb, ...args], {cwd: projects});
    const archive = await plain.request.get(new URL(href, base).href);
    assert.equal(archive.status(), 200);
    const packed = execFileSync('tar', ['-xzOf', '-', './app/src/main.rt'], {input: await archive.body()});
    assert.deepEqual(packed, await readFile(join(projects, args.at(-1), 'app/src/main.rt')));
  }
  await catalog.getByRole('article', {name: 'Relay', exact: true}).getByRole('link', {name: 'Guide'}).click();
  await plain.waitForURL(`${base}/docs/streams.html#native-relay`);
  await plain.getByRole('heading', {name: 'Run native Relay'}).waitFor();
  await plain.goto(`${base}/docs/native.html#pack`);
  const binding = plain.locator('strong').filter({hasText:'127.0.0.1'});
  assert.equal(await binding.locator('code').textContent(), '127.0.0.1');
  assert.doesNotMatch(await binding.innerText(), /`/);
  // Direct links reveal their chapter, and other topics work without JavaScript.
  const chapters = plain.getByRole('navigation', {name: 'Chapters', exact: true});
  await chapters.locator('a[aria-current="page"]').waitFor();
  const sql = chapters.getByRole('link', {name: 'SQL databases'});
  assert.equal(await sql.isVisible(), false);
  await chapters.getByText('Data and jobs', {exact: true}).press('Enter');
  await sql.click();
  await plain.waitForURL(`${base}/docs/sql.html`);
  assert.equal(await sql.getAttribute('aria-current'), 'page');
  await plain.close();

  await page.getByRole('navigation', {name: 'Main'}).getByRole('link', {name: 'Docs'}).click();
  await page.getByRole('heading', {name: 'Quickstart'}).waitFor();
  assert.notEqual(await root.getAttribute('data-hum-session'), home);
  const setup = await page.locator('main pre code').first().innerText();
  assert.ok(setup.includes('https://hardt-llc.github.io/hum/install.sh | sh'));
  assert.ok(setup.includes('hum new --triage inbox\ncd inbox\nhum dev'));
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
  const browse = page.getByText('Browse docs', {exact: true});
  await browse.click();
  const menu = page.getByRole('navigation', {name: 'Chapters', exact: true});
  const {x, width} = await browse.boundingBox();
  const bounds = await menu.boundingBox();
  assert.ok(bounds.x + bounds.width >= x + width - 1, 'the mobile menu spans both columns');
  await menu.getByRole('link', {name: 'Your first app'}).click();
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
