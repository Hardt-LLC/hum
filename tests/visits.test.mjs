import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {serve} from './serve.mjs';

const pageScript = fileURLToPath(new URL('../web/visit.js', import.meta.url));

async function board(t, javaScriptEnabled = true, options = {}) {
  const origin = await serve(t, 'server', undefined, {pageScript, ...options});
  const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
  t.after(() => browser.close());
  const context = await browser.newContext({javaScriptEnabled, viewport: {width: 360, height: 740}});
  context.setDefaultTimeout(6000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin);
  return {origin, page, field: page.getByLabel('New task'), link: name => page.getByRole('link', {name, exact: true})};
}

test('bookmarked filters and native form submissions work without the module', async t => {
  const {page, origin, field, link} = await board(t, false);
  await page.getByText('Board progress', {exact:true}).click();
  await page.getByText('50% of all release tasks are complete.').waitFor();
  await link('Open').click();
  assert.equal(page.url(), `${origin}/?state=open`);
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Check the release notes']);
  await page.getByRole('button', {name: 'Complete Check the release notes'}).click();
  await page.getByText('No open tasks.', {exact: true}).waitFor();
  await link('Done').click();
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Check the release notes', 'Run the library tests']);
  await field.fill('   ');
  await page.getByRole('button', {name: 'Add task'}).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(), '   ');
  await field.fill('Pack the release');
  await field.press('Enter');
  await page.getByText('Pack the release', {exact: true}).waitFor();
});

test('filter visits and history retain the composer and fetch current server state', async t => {
  const {page, origin, field, link} = await board(t);
  await field.fill('Unsubmitted draft');
  const navigations = [];
  page.on('request', req => { if (req.isNavigationRequest()) navigations.push(req.url()); });
  await link('Open').click();
  await page.waitForURL(`${origin}/?state=open`);
  assert.match(await page.title(), /Open/);
  await link('Done').click();
  await page.waitForURL(`${origin}/?state=done`);
  assert.match(await page.title(), /Done/);
  await page.request.patch(`${origin}/api/tasks/2`, {data: {done: false}});
  await page.goBack();
  await page.getByRole('button', {name: 'Complete Run the library tests'}).waitFor();
  assert.equal(await field.inputValue(), 'Unsubmitted draft');
  await page.goForward();
  await page.getByText('No completed tasks.', {exact: true}).waitFor();
  assert.equal(await field.inputValue(), 'Unsubmitted draft');
  assert.match(await page.title(), /Done/);
  assert.deepEqual(navigations, []);
});

test('row POST sends its submitter, preserves the draft and follows the filtered redirect', async t => {
  const {page, origin, field, link} = await board(t);
  await field.fill('Still writing');
  await link('Open').click();
  await page.waitForURL(`${origin}/?state=open`);
  await page.getByRole('button', {name: 'Complete Check the release notes'}).click();
  await page.getByText('No open tasks.', {exact: true}).waitFor();
  assert.equal(await field.inputValue(), 'Still writing');
  assert.equal(page.url(), `${origin}/?state=open`);
  const tasks = await (await page.request.get(`${origin}/api/tasks?state=done`)).json();
  assert.equal(tasks.length, 2);
  await field.fill('   ');
  await page.getByRole('button', {name: 'Add task'}).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(), '   ');
  assert.equal(await field.evaluate(node => node === document.activeElement), true);
  assert.equal(page.url(), `${origin}/?state=open`);
  await page.getByText('No open tasks.', {exact: true}).waitFor();
  await field.fill('Ship A+B & C');
  await field.press('Enter');
  await page.getByText('Ship A+B & C', {exact: true}).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(page.url(), `${origin}/`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('Back during a row update restores the previous filter without losing the composer', async t => {
  const {page, origin, field, link} = await board(t);
  await link('Open').click();
  await page.waitForURL(`${origin}/?state=open`);
  await link('Done').click();
  await page.waitForURL(`${origin}/?state=done`);
  await field.fill('Keep this draft');
  const gate = Promise.withResolvers();
  const action = `${origin}/tasks/2?state=done`;
  await page.route(action, async route => { await gate.promise; await route.continue(); });
  const sent = page.waitForRequest(action);
  try {
    await page.getByRole('button', {name:'Reopen Run the library tests'}).click();
    await sent;
    await page.goBack();
    await page.waitForURL(`${origin}/?state=open`);
  } finally { gate.resolve(); }
  await page.getByRole('button', {name:'Complete Run the library tests'}).waitFor();
  assert.equal(await field.inputValue(), 'Keep this draft');
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Check the release notes', 'Run the library tests']);
});

test('a validation link targets the field in the visible bookmark, not a POST endpoint', async t => {
  const {page, origin, field, link} = await board(t);
  await page.route(`${origin}/tasks`, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('<label', '<a href="#new-task">Correct the title</a><label');
    await route.fulfill({response, body});
  });
  await field.fill('   ');
  await field.press('Enter');
  await link('Correct the title').click();
  await page.waitForURL(`${origin}/#new-task`);
  assert.equal(await field.inputValue(), '   ');
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
});

test('a lost POST response and a second activation cannot duplicate a committed task', async t => {
  const {page, origin, field, link} = await board(t);
  await page.goto(`${origin}/#new-task`);
  await field.fill('Only once');
  const writes = [];
  await page.route(`${origin}/tasks`, async route => {
    writes.push(route.request().postData());
    await route.fetch({maxRedirects: 0}); // Commit, then lose the response on its way back.
    await route.abort();
  });
  const add = page.getByRole('button', {name: 'Add task'});
  await add.evaluate(node => { node.form.requestSubmit(node); node.form.requestSubmit(node); });
  await page.getByRole('status').filter({hasText: /check/i}).waitFor();
  assert.equal(await field.inputValue(), 'Only once');
  assert.deepEqual(writes, ['title=Only+once']);
  const tasks = await (await page.request.get(`${origin}/api/tasks`)).json();
  assert.equal(tasks.filter(task => task.title === 'Only once').length, 1);
  await link('Check current page').click();
  await page.getByText('Only once', {exact:true}).waitFor();
  assert.equal(page.url(), `${origin}/#new-task`);
  assert.equal(writes.length, 1);
});

for (const outcome of ['accepted', 'invalid', 'lost']) {
  test(`a filter waits for the ${outcome} submission result and marked writes are visibly unavailable`, async t => {
    const {page, origin, field, link} = await board(t);
    const gate = Promise.withResolvers();
    const title = outcome === 'invalid' ? '   ' : 'Release candidate';
    await page.route(`${origin}/tasks`, async route => {
      await gate.promise;
      if (outcome !== 'lost') return route.continue();
      await route.fetch({maxRedirects:0});
      await route.abort();
    });
    const add = page.getByRole('button', {name:'Add task'});
    const complete = page.getByRole('button', {name:'Complete Check the release notes'});
    await field.fill(title);
    const sent = page.waitForRequest(`${origin}/tasks`);
    await add.click();
    await sent;
    try {
      assert.ok(await add.isDisabled());
      assert.ok(await complete.isDisabled());
      await link('Done').click();
    } finally { gate.resolve(); }
    if (outcome === 'accepted') {
      await page.waitForURL(`${origin}/?state=done`);
      assert.equal(await field.inputValue(), '');
      assert.deepEqual(await page.locator('li span').allTextContents(), ['Run the library tests']);
    } else {
      if (outcome === 'lost') await link('Check current page').waitFor();
      else await page.getByRole('alert').waitFor();
      assert.equal(await field.inputValue(), title);
      assert.equal(page.url(), `${origin}/`);
    }
    assert.ok(await add.isEnabled());
    const tasks = await (await page.request.get(`${origin}/api/tasks`)).json();
    assert.equal(tasks.filter(task => task.title === title).length, outcome === 'invalid' ? 0 : 1);
  });
}

test('a native POST validation document keeps native navigation instead of enrolling its POST-only URL', async t => {
  const {page, origin, field, link} = await board(t);
  await field.fill('   ');
  await page.locator('#add-task').evaluate(form => form.submit());
  await page.waitForURL(`${origin}/tasks`);
  await page.getByRole('alert').waitFor();
  const next = page.waitForRequest(`${origin}/?state=open`);
  await link('Open').click();
  assert.ok((await next).isNavigationRequest());
});

test('crossing region histories restores the full bookmark including its anchor', async t => {
  const {page, origin, field, link} = await board(t);
  const bookmark = `${origin}/?state=open#new-task`;
  await page.goto(bookmark);
  await link('Done').click();
  await page.waitForURL(`${origin}/?state=done`);
  await page.goBack();
  await page.getByRole('button', {name:'Complete Check the release notes'}).waitFor();
  await field.fill('Switch regions');
  await field.press('Enter');
  await page.getByText('Switch regions', {exact:true}).waitFor();
  await page.goBack();
  await page.getByRole('link', {name:'Open', exact:true}).and(page.locator('[aria-current="page"]')).waitFor();
  assert.equal(page.url(), bookmark);
});

test('a GET form includes repeated fields and the chosen button in its bookmark', async t => {
  const {page, origin, field} = await board(t);
  await field.fill('Keep me');
  await page.evaluate(() => {
    const form = document.createElement('form');
    form.method = 'get'; form.action = '/?discard=yes'; form.dataset.humVisit = 'tasks';
    for (const value of ['two words', 'A+B']) {
      const input = document.createElement('input');
      input.type = 'hidden'; input.name = 'tag'; input.value = value; form.append(input);
    }
    const submit = document.createElement('button');
    submit.name = 'state'; submit.value = 'done'; submit.textContent = 'Browse completed';
    form.append(submit); document.querySelector('footer').append(form);
  });
  await page.getByRole('button', {name: 'Browse completed'}).click();
  await page.waitForURL(`${origin}/?tag=two+words&tag=A%2BB&state=done`);
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Run the library tests']);
  assert.equal(await field.inputValue(), 'Keep me');
});

async function pauseOpenBody(page) {
  await page.evaluate(() => {
    const fetchPage = window.fetch;
    let first = true;
    window.fetch = async (...args) => {
      const result = await fetchPage(...args);
      if (first && new URL(result.url).search === '?state=open') {
        first = false;
        const read = result.text.bind(result);
        result.text = async () => {
          const body = await read();
          await new Promise(resolve => { window.releaseFirstBody = resolve; });
          return body;
        };
      }
      return result;
    };
  });
}

async function heldBody(page) {
  await page.waitForFunction(() => typeof window.releaseFirstBody === 'function');
  return () => page.evaluate(async () => { window.releaseFirstBody(); await new Promise(requestAnimationFrame); });
}

async function holdOpenFilter(page, link) {
  await pauseOpenBody(page);
  await link('Open').click();
  return heldBody(page);
}

test('a fragment visit supersedes a slow filter even before the first region update', async t => {
  const {page, origin, link} = await board(t);
  const release = await holdOpenFilter(page, link);
  await page.evaluate(() => { location.hash = 'new-task'; });
  await page.waitForURL(`${origin}/#new-task`);
  await release();
  assert.equal(page.url(), `${origin}/#new-task`);
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Check the release notes', 'Run the library tests']);
});

test('a late HTML body cannot replace the newer filter or steal its focus', async t => {
  const {page, origin, link} = await board(t);
  const release = await holdOpenFilter(page, link);
  await link('Done').click();
  await page.waitForURL(`${origin}/?state=done`);
  await release();
  assert.deepEqual(await page.locator('li span').allTextContents(), ['Run the library tests']);
  assert.match(await page.title(), /Done/);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Task list');
});

test('non-HTML and pages without the requested region open as full GET documents', async t => {
  const {page, origin, link} = await board(t);
  for (const [label, path] of [['API reference', '/docs'], ['View JSON', '/api/tasks']]) {
    await link(label).evaluate(a => { a.dataset.humVisit = 'tasks'; });
    const requests = [];
    const record = req => { if (req.url() === origin + path) requests.push([req.method(), req.resourceType()]); };
    page.on('request', record);
    await link(label).click();
    await page.waitForURL(origin + path);
    if (path === '/docs') await page.getByRole('link', {name: 'OpenAPI JSON'}).waitFor();
    else assert.equal(JSON.parse(await page.locator('body').innerText())[0].title, 'Check the release notes');
    page.off('request', record);
    assert.deepEqual(requests, [['GET', 'fetch'], ['GET', 'document']]);
    await page.goto(origin);
  }
});

test('a lost session opens the native login page without resending the mutation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-private-visits-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'reviewer', keys], {encoding: 'utf8'}).trim();
  const {page, field} = await board(t, true, {keys});
  await page.getByLabel('Access key').fill(key);
  await page.getByRole('button', {name: 'Sign in'}).click();
  await field.fill('Unsent review');
  await page.context().clearCookies();
  const posts = [];
  page.on('request', req => { if (req.method() === 'POST') posts.push(req.resourceType()); });
  await page.getByRole('button', {name: 'Add task'}).click();
  await page.getByLabel('Access key').waitFor();
  assert.equal(new URL(page.url()).pathname, '/_hum/session');
  assert.equal(await page.getByLabel('Access key').inputValue(), '');
  assert.deepEqual(posts, ['fetch']);
});

test('changing accounts in another tab refreshes the whole shell and cannot submit an old draft as the new user', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-visit-switch-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const keys = join(dir, 'keys');
  const key = user => execFileSync('./hum', ['key', user, keys], {encoding:'utf8'}).trim();
  const alice = key('alice'), bob = key('bob');
  const {page, field, link} = await board(t, true, {keys});
  async function signIn(tab, credential, user) {
    await tab.getByLabel('Access key').fill(credential);
    await tab.getByRole('button', {name:'Sign in'}).click();
    await tab.getByText(`Signed in as ${user}`).waitFor();
  }
  const initial = page.waitForResponse(r => r.request().resourceType() === 'fetch' && new URL(r.url()).pathname === '/');
  await signIn(page, alice, 'alice');
  await (await initial).finished();
  await page.locator('summary', {hasText:'Board progress'}).click();
  await field.fill('Only for Alice');
  const other = await page.context().newPage();
  const bookmark = page.url(), origin = new URL(bookmark).origin;
  await other.goto(bookmark);
  // An actual stream invalidation starts in Alice's page. Delay the network
  // request itself until the cookie now identifies Bob: its HTML must not land.
  await page.evaluate(() => {
    const request = window.fetch;
    window.fetch = async (...args) => {
      window.fetch = request;
      await new Promise(resolve => { window.sendLiveRead = resolve; });
      return request(...args);
    };
  });
  const change = await other.request.post(`${origin}/board/tasks`, {headers:{Origin:origin}, data:{title:'Published before switch'}});
  assert.equal(change.status(), 204);
  await page.waitForFunction(() => typeof window.sendLiveRead === 'function');
  await other.getByRole('button', {name:'Sign out'}).click();
  await signIn(other, bob, 'bob');
  const incoming = page.waitForResponse(r => r.url() === bookmark && r.request().resourceType() === 'fetch');
  await page.evaluate(() => window.sendLiveRead());
  const response = await incoming;
  assert.match(await response.text(), /Signed in as bob/);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await page.getByText('Published before switch', {exact:true}).count(), 0);
  assert.equal(await field.inputValue(), 'Only for Alice');
  await link('Open').click();
  await page.getByText('Signed in as bob').waitFor();
  assert.equal(await page.locator('summary', {hasText:'Board progress'}).evaluate(node => node.parentElement.open), false);
  assert.equal(await field.inputValue(), '');
  await page.goto(`${page.url()}#new-task`);
  await field.fill('Logout'); // Ordinary content, not an account action.
  await other.getByRole('button', {name:'Sign out'}).click();
  await signIn(other, alice, 'alice');
  await field.press('Enter');
  await page.getByText('Signed in as alice').waitFor();
  assert.equal(new URL(page.url()).search, '?state=open');
  const tasks = await (await page.request.get(new URL('/api/tasks', page.url()).href)).json();
  assert.equal(new URL(page.url()).hash, '#new-task');
  assert.ok(!tasks.some(task => task.title === 'Logout'));
});

async function signedBoard(t, javaScriptEnabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-board-updates-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'reviewer', keys], {encoding:'utf8'}).trim();
  const {page: writer, field} = await board(t, javaScriptEnabled, {keys});
  await writer.getByLabel('Access key').fill(key);
  await writer.getByRole('button', {name:'Sign in'}).click();
  await writer.getByText('Signed in as reviewer').waitFor();
  return {writer, field, origin:new URL(writer.url()).origin}; // Login uses a dedicated origin.
}

test('signed-in draft controls submit and recover from validation natively with JavaScript disabled', async t => {
  const {writer, origin, field} = await signedBoard(t, false);
  const writes = [];
  writer.on('request', req => { if (req.method() === 'POST') writes.push([req.url(), req.isNavigationRequest()]); });
  await field.fill('   ');
  await field.press('Enter');
  await writer.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(), '   ');
  await field.fill('Ship without scripts');
  await field.press('Enter');
  await writer.getByText('Ship without scripts', {exact:true}).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(writes, [[`${origin}/tasks`, true], [`${origin}/tasks`, true]]);
});

test('two signed-in boards refresh filtered rows without losing a draft, focus or history', async t => {
  const {writer, field, origin} = await signedBoard(t);
  const reader = await writer.context().newPage();
  const bookmark = `${origin}/?state=open`;
  const connected = reader.waitForResponse(r => r.url() === `${origin}/board/events` && r.status() === 200);
  await reader.goto(bookmark);
  await connected;
  const draft = reader.getByLabel('New task');
  await draft.focus();
  await reader.keyboard.insertText('My unsent draft'); // One native undo transaction.
  await draft.evaluate(el => el.setSelectionRange(3, 9, 'backward'));
  const before = await reader.evaluate(() => history.length);
  const requests = [];
  reader.on('request', req => { if (req.method() !== 'GET' || req.isNavigationRequest()) requests.push(req.url()); });
  await field.fill('Confirm <release>');
  await field.press('Enter');
  await reader.getByText('Confirm <release>', {exact:true}).waitFor();
  await writer.getByRole('button', {name:'Complete Confirm <release>'}).click();
  await reader.getByText('Confirm <release>', {exact:true}).waitFor({state:'detached'});
  assert.equal(await draft.inputValue(), 'My unsent draft');
  assert.deepEqual(await draft.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd,
    el.selectionDirection, el.closest('[data-hum-events]')?.querySelector('li span')?.textContent]),
    [true, 3, 9, 'backward', 'Check the release notes']);
  await draft.press('ControlOrMeta+z');
  assert.equal(await draft.inputValue(), '');
  assert.equal(reader.url(), bookmark);
  assert.equal(await reader.evaluate(() => history.length), before);
  assert.deepEqual(requests, []);
  const tasks = await (await reader.request.get(`${origin}/api/tasks`)).json();
  assert.deepEqual(tasks.filter(task => task.title === 'Confirm <release>'), [{id:3, title:'Confirm <release>', done:true}]);
});

test('a keyboard-opened board disclosure refreshes its content and focus, but a filter visit resets it', async t => {
  const {writer, origin} = await signedBoard(t);
  const summary = writer.locator('summary', {hasText:'Board progress'});
  await summary.focus();
  await summary.press('Enter');
  await writer.getByText('50% of all release tasks are complete.').waitFor();
  const changed = await writer.request.post(`${origin}/board/tasks/1`, {headers:{Origin:origin}, data:{done:true}});
  assert.equal(changed.status(), 204);
  await writer.getByText('100% of all release tasks are complete.').waitFor();
  assert.ok(await summary.evaluate(node => node === document.activeElement));
  await writer.getByRole('link', {name:'Done', exact:true}).click();
  await writer.waitForURL(`${origin}/?state=done`);
  assert.equal(await summary.evaluate(node => node.parentElement.open), false);
});

test('a late disclosure refresh keeps only unambiguous local toggles in the same region', async t => {
  const {writer, origin} = await signedBoard(t);
  const reader = await writer.context().newPage(), bookmark = `${origin}/?state=open`;
  let revision = 0;
  await reader.route(bookmark, async route => {
    const response = await route.fetch();
    const part = (label, key, open = false) => `<details ${key ? `data-hum-disclosure="${key}"` : ''} ${open ? 'open' : ''} title="Version ${revision}"><summary>${label}</summary><p>Revision ${revision}</p></details>`;
    const previous = !revision;
    const panels = part('Closing', 'closing', true) + part('Untouched', 'default', !previous) +
      part('Old duplicate', 'old-dup') + (previous ? part('Other old copy', 'old-dup') : '') +
      part('New duplicate', 'new-dup') + (previous ? '' : part('Other new copy', 'new-dup')) +
      part('Removed key', previous ? 'old-key' : '') + part('Changed key', previous ? 'first' : 'second') +
      `<div data-hum-region="${previous ? 'first-panel' : 'second-panel'}"><div data-hum-region="inner">${part('Moved', 'moved')}</div></div>` +
      `<div data-hum-region="feed" ${previous ? 'data-hum-events="/board/events"' : ''}>${part('Stream changed', 'stream')}</div>` +
      `<div data-hum-region="left">${part('First region', 'shared')}</div><div data-hum-region="right">${part('Other region', 'shared')}</div>`;
    const body = (await response.text()).replace('<div class="task-entry">', `${panels}<div class="task-entry">`);
    await route.fulfill({response, body});
  });
  const initial = reader.waitForResponse(r => r.url() === bookmark && r.request().resourceType() === 'fetch');
  await reader.goto(bookmark);
  await (await initial).finished();
  const panel = name => reader.locator('details').filter({has:reader.getByText(name, {exact:true})});
  await pauseOpenBody(reader);
  revision = 1;
  assert.equal((await writer.request.post(`${origin}/board/tasks/2`, {headers:{Origin:origin}, data:{done:false}})).status(), 204);
  const release = await heldBody(reader);
  try {
    for (const name of ['Old duplicate','Other old copy','New duplicate','Removed key','Changed key','Moved','Stream changed','First region','Closing']) {
      await panel(name).locator('summary').click();
    }
    await panel('Closing').evaluate(node => { node.title = 'Local title'; node.querySelector('p').textContent = 'Local note'; });
  } finally { await release(); }
  await reader.getByRole('button', {name:'Complete Run the library tests'}).waitFor();
  assert.deepEqual(await panel('Closing').evaluate(node => [node.open, node.title, node.querySelector('p').textContent]), [false, 'Version 1', 'Revision 1']);
  assert.equal(await panel('Untouched').evaluate(node => node.open), true);
  assert.equal(await panel('First region').evaluate(node => node.open), true);
  for (const name of ['Old duplicate','New duplicate','Other new copy','Removed key','Changed key','Moved','Stream changed','Other region']) {
    assert.equal(await panel(name).evaluate(node => node.open), false, name);
  }
});

// An independent region on the real stream witnesses a completed background
// read, even when the editor's region must defer its own replacement.
function withPulse(html, revision) {
  return html.replace('<footer>', `<footer data-hum-region="pulse" data-hum-events="/board/events"><output>Stream revision ${revision}</output>`);
}

test('publishing validation survives a late live read, a filter and a later notification until the form succeeds', async t => {
  const {writer, origin, field} = await signedBoard(t);
  const bookmark = `${origin}/?state=open`;
  let revision = 0;
  await writer.route(url => url.origin === origin && url.pathname === '/', async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:withPulse(await response.text(), revision)});
  });
  const initial = writer.waitForResponse(r => r.url() === bookmark && r.request().resourceType() === 'fetch');
  await writer.goto(bookmark);
  await (await initial).finished();
  await pauseOpenBody(writer);
  const change = await writer.request.post(`${origin}/board/tasks/2`, {headers:{Origin:origin}, data:{done:false}});
  assert.equal(change.status(), 204);
  const release = await heldBody(writer);
  try {
    await field.fill('   ');
    await field.press('Enter');
    await writer.getByRole('alert').waitFor();
  } finally { await release(); }
  assert.equal(await field.inputValue(), '   ');
  assert.ok(await field.evaluate(el => el === document.activeElement && el.getAttribute('aria-invalid') === 'true'));
  assert.equal(writer.url(), bookmark);
  await writer.getByRole('link', {name:'Done', exact:true}).click();
  await writer.waitForURL(`${origin}/?state=done`);
  revision = 1;
  const changed = await writer.request.post(`${origin}/board/tasks`, {headers:{Origin:origin}, data:{title:'Another task'}});
  assert.equal(changed.status(), 204);
  await writer.getByText('Stream revision 1', {exact:true}).waitFor();
  assert.equal(await field.inputValue(), '   ');
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.ok(await writer.getByRole('alert').isVisible());
  await field.fill('Ready to ship');
  await field.press('Enter');
  await writer.getByText('Ready to ship', {exact:true}).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await writer.getByRole('alert').count(), 0);
});

test('a notification about a lost publishing POST never replays the write or erases its warning', async t => {
  const {writer, origin, field} = await signedBoard(t);
  const writes = [];
  writer.on('request', req => { if (req.method() === 'POST') writes.push(req.url()); });
  await writer.route(`${origin}/board/tasks`, async route => {
    const committed = await route.fetch({maxRedirects:0});
    assert.equal(committed.status(), 204);
    await route.abort();
  });
  await field.fill('Published once');
  await writer.getByRole('button', {name:'Add task'}).evaluate(button => {
    button.form.requestSubmit(button); button.form.requestSubmit(button);
  });
  const check = writer.getByRole('link', {name:'Check current page'});
  await check.waitFor();
  assert.equal(await field.inputValue(), 'Published once');
  await check.click();
  await writer.getByText('Published once', {exact:true}).waitFor();
  assert.deepEqual(writes, [`${origin}/board/tasks`]);
  const tasks = await (await writer.request.get(`${origin}/api/tasks`)).json();
  assert.equal(tasks.filter(t => t.title === 'Published once').length, 1);
});

test('reconnecting to the stream reads changes missed while disconnected', async t => {
  const {writer, origin} = await signedBoard(t);
  const reader = await writer.context().newPage();
  const events = `${origin}/board/events`, bookmark = `${origin}/?state=open`;
  let attempts = 0;
  const resume = Promise.withResolvers();
  await reader.route(events, async route => {
    if (!attempts++) {
      // End a real EventSource response cleanly; the browser reconnects. Event
      // data must never become a request target or inserted markup.
      return route.fulfill({contentType:'text/event-stream', body:'retry: 100\ndata: <b>not a board row</b>\n\n'});
    }
    await resume.promise;
    return route.continue();
  });
  let connections = 0;
  const reconnect = reader.waitForRequest(req => req.url() === events && ++connections === 2);
  await reader.goto(bookmark);
  try {
    await reconnect;
    const changed = await writer.request.patch(`${origin}/api/tasks/2`, {headers:{Origin:origin}, data:{done:false}});
    assert.equal(changed.status(), 200); // The ordinary JSON endpoint does not announce.
    const fresh = reader.waitForResponse(r => r.url() === bookmark && r.request().resourceType() === 'fetch');
    resume.resolve();
    await fresh;
    await reader.getByRole('button', {name:'Complete Run the library tests'}).waitFor();
    assert.equal(await reader.getByText('not a board row').count(), 0);
    assert.equal(reader.url(), bookmark);
  } finally { resume.resolve(); }
});

test('a draft edited during a live GET survives its late body and the next visit uses the chosen filter', async t => {
  const {writer, origin} = await signedBoard(t);
  const reader = await writer.context().newPage();
  const bookmark = `${origin}/?state=open`;
  const connected = reader.waitForResponse(r => r.url() === bookmark && r.request().resourceType() === 'fetch');
  await reader.goto(bookmark);
  await (await connected).finished();
  await pauseOpenBody(reader);
  const rejected = await writer.request.post(`${origin}/board/tasks/2`, {headers:{Origin:origin}, data:{done:'false'}});
  assert.equal(rejected.status(), 422);
  const changed = await writer.request.post(`${origin}/board/tasks/2`, {headers:{Origin:origin}, data:{done:false}});
  assert.equal(changed.status(), 204);
  const release = await heldBody(reader);
  // Unmarked fields still defer a background refresh, even after blur.
  await reader.locator('[data-hum-region="tasks"]').evaluate(region => {
    const input = document.createElement('input'); input.setAttribute('aria-label', 'Row note'); region.append(input);
  });
  const draft = reader.getByLabel('Row note');
  await draft.fill('Keep this local edit');
  await reader.getByLabel('New task').focus();
  await release();
  assert.equal(await draft.inputValue(), 'Keep this local edit');
  assert.equal(await reader.getByRole('button', {name:'Complete Run the library tests'}).count(), 0);
  await reader.getByRole('link', {name:'Done', exact:true}).click();
  await reader.getByText('No completed tasks.', {exact:true}).waitFor();
  assert.equal(reader.url(), `${origin}/?state=done`);
});

test('late live HTML keeps only matching public edits and adopts new server defaults and form boundaries', async t => {
  const {writer, origin} = await signedBoard(t);
  const reader = await writer.context().newPage();
  const bookmark = `${origin}/?state=open`;
  let revision = 0;
  // Serve a second consumer's ordinary forms with the real page, identity,
  // events endpoint and publisher. Only the response markup varies by revision.
  await reader.route(bookmark, async route => {
    const response = await route.fetch();
    const live = route.request().resourceType() === 'fetch';
    const extra = `<p>Review ${live ? revision : 'document'}</p><form id="review" method="post" action="/reviews/7">
      <textarea name="note" aria-label="Note" maxlength="${revision ? 80 : 120}" data-hum-draft="review-7-note">Default ${revision}</textarea>
      <input type="checkbox" name="pinned" aria-label="Pinned" data-hum-draft="review-7-pin">
      <select name="stage" aria-label="Stage" data-hum-draft="review-7-stage"><option value="a">A</option><option value="b">B</option></select>
      <input type="text" name="caption" aria-label="Untouched caption" data-hum-draft="review-7-caption" value="Caption ${revision}">
      <input type="text" name="item" aria-label="Current item" data-hum-draft="item-${revision}" value="Item ${revision}">
      <input type="hidden" name="csrf" data-hum-draft="bad-token" value="server-${revision}">
    </form><form method="post" action="${revision ? '/reviews/8' : '/reviews/7'}">
      <input name="alias" aria-label="Alias" data-hum-draft="alias" value="Server alias ${revision}"></form>
    <form method="post" action="/account/profile"><input name="memo" aria-label="Account memo" data-hum-draft="memo" value="Server memo ${revision}"></form>
    <form method="post" action="/reviews/7"><input name="xsrf" aria-label="Token" data-hum-draft="bad-xsrf" value="Server token ${revision}"></form>`;
    const body = withPulse(await response.text(), revision).replace('<div class="task-entry">', `${extra}<div class="task-entry">`);
    await route.fulfill({response, body});
  });
  await reader.goto(bookmark);
  await reader.getByText('Review 0', {exact:true}).waitFor();
  const note = reader.getByLabel('Note', {exact:true});
  const pinned = reader.getByLabel('Pinned'), stage = reader.getByLabel('Stage');
  await pinned.check();
  await stage.selectOption('b');
  await reader.getByLabel('Current item').fill('Belongs to the first record');
  await reader.getByLabel('Alias').fill('Only for the review form');
  await reader.getByLabel('Account memo').fill('Account only');
  await reader.getByLabel('Token').fill('Not for transfer');
  await reader.locator('input[name=csrf]').evaluate(el => {
    el.value = 'obsolete'; el.dispatchEvent(new Event('input', {bubbles:true}));
  });
  await pauseOpenBody(reader);
  const publish = () => writer.request.post(`${origin}/board/tasks/2`, {headers:{Origin:origin}, data:{done:false}});
  revision = 1;
  assert.equal((await publish()).status(), 204);
  const release = await heldBody(reader);
  await note.fill('Typed after the request');
  await note.evaluate(el => el.setSelectionRange(6, 11, 'backward'));
  await release();
  await reader.getByText('Review 1', {exact:true}).waitFor();
  assert.deepEqual(await note.evaluate(el => [el.value, el === document.activeElement, el.selectionStart, el.selectionEnd, el.selectionDirection]),
    ['Typed after the request', true, 6, 11, 'backward']);
  assert.equal(await note.getAttribute('maxlength'), '80');
  assert.ok(await pinned.isChecked());
  assert.equal(await stage.inputValue(), 'b');
  assert.equal(await reader.getByLabel('Untouched caption').inputValue(), 'Caption 1');
  assert.equal(await reader.getByLabel('Current item').inputValue(), 'Item 1');
  assert.equal(await reader.getByLabel('Alias').inputValue(), 'Server alias 1');
  assert.equal(await reader.getByLabel('Account memo').inputValue(), 'Server memo 1');
  assert.equal(await reader.getByLabel('Token').inputValue(), 'Server token 1');
  assert.equal(await reader.locator('input[name=csrf]').inputValue(), 'server-1');
  assert.ok(!await reader.evaluate(() => JSON.stringify(history.state).includes('Typed after')));
  // The native reset uses the *latest server defaults*, not a cached snapshot.
  await note.evaluate(el => el.form.reset());
  assert.equal(await note.inputValue(), 'Default 1');
  assert.equal(await pinned.isChecked(), false);
  assert.equal(await stage.inputValue(), 'a');
  await stage.focus(); // A native picker can be open; do not replace it even if its draft is recoverable.
  revision = 2;
  assert.equal((await publish()).status(), 204);
  await reader.getByText('Stream revision 2', {exact:true}).waitFor();
  assert.ok(await reader.getByText('Review 1', {exact:true}).isVisible());
  assert.ok(await stage.evaluate(el => el === document.activeElement));
  await note.focus();
  await reader.getByText('Review 2', {exact:true}).waitFor();
  assert.equal(await note.inputValue(), 'Default 2');
});

test('multipart, credentials outside the form and sign-out actions remain native', async t => {
  const {page, origin, field} = await board(t);
  for (const kind of ['multipart', 'password', 'sign-out', 'sign-out button']) {
    await field.fill('Native form');
    await page.locator('#add-task').evaluate((form, kind) => {
      if (kind === 'multipart') form.enctype = 'multipart/form-data';
      if (kind === 'password') {
        const input = document.createElement('input');
        input.type = 'password'; input.name = 'proof'; input.setAttribute('form', form.id);
        document.querySelector('footer').append(input);
      }
      if (kind === 'sign-out') form.action = '/_hum/session';
      if (kind === 'sign-out button') {
        const button = document.querySelector('button[form="add-task"]');
        button.name = 'action'; button.value = 'sign-out';
      }
    }, kind);
    const outgoing = page.waitForRequest(req => req.method() === 'POST');
    await page.getByRole('button', {name: 'Add task'}).click();
    assert.ok((await outgoing).isNavigationRequest(), kind);
    await page.goto(origin);
  }
});
