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
    window.fetch = async (...args) => {
      const result = await fetchPage(...args);
      if (new URL(result.url).search === '?state=open') {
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
  await signIn(page, alice, 'alice');
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole('button', {name:'Sign out'}).click();
  await signIn(other, bob, 'bob');
  await link('Open').click();
  await page.getByText('Signed in as bob').waitFor();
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

async function signedBoard(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hum-board-updates-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const keys = join(dir, 'keys');
  const key = execFileSync('./hum', ['key', 'reviewer', keys], {encoding:'utf8'}).trim();
  const {page: writer, field} = await board(t, true, {keys});
  await writer.getByLabel('Access key').fill(key);
  await writer.getByRole('button', {name:'Sign in'}).click();
  await writer.getByText('Signed in as reviewer').waitFor();
  return {writer, field, origin:new URL(writer.url()).origin}; // Login uses a dedicated origin.
}

test('two signed-in boards refresh filtered rows without losing a draft, focus or history', async t => {
  const {writer, field, origin} = await signedBoard(t);
  const reader = await writer.context().newPage();
  const bookmark = `${origin}/?state=open`;
  const connected = reader.waitForResponse(r => r.url() === `${origin}/board/events` && r.status() === 200);
  await reader.goto(bookmark);
  await connected;
  const draft = reader.getByLabel('New task');
  await draft.fill('My unsent draft');
  const before = await reader.evaluate(() => history.length);
  const requests = [];
  reader.on('request', req => { if (req.method() !== 'GET' || req.isNavigationRequest()) requests.push(req.url()); });
  await field.fill('Confirm <release>');
  await field.press('Enter');
  await reader.getByText('Confirm <release>', {exact:true}).waitFor();
  await writer.getByRole('button', {name:'Complete Confirm <release>'}).click();
  await reader.getByText('Confirm <release>', {exact:true}).waitFor({state:'detached'});
  assert.equal(await draft.inputValue(), 'My unsent draft');
  assert.ok(await draft.evaluate(el => document.activeElement === el));
  assert.equal(reader.url(), bookmark);
  assert.equal(await reader.evaluate(() => history.length), before);
  assert.deepEqual(requests, []);
  const tasks = await (await reader.request.get(`${origin}/api/tasks`)).json();
  assert.deepEqual(tasks.filter(task => task.title === 'Confirm <release>'), [{id:3, title:'Confirm <release>', done:true}]);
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
  // This board normally keeps the draft outside the list. Exercise a different
  // consumer that has an editable field *inside* its subscribed region.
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
