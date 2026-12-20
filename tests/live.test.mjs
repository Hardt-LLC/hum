import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from './serve.mjs';

async function documents(t, example) {
  const base = await serve(t, example);
  return async () => {
    const response = await fetch(base);
    const html = await response.text();
    assert.equal(response.status, 200, html);
    const token = html.match(/data-hum-session="([^"]+)"/)[1];
    return { html, async event(revision, slot, kind, fields = [], status = 200, headers = {}) {
      const res = await fetch(`${base}/_hum`, {
        method: 'POST', body: JSON.stringify({ revision, slot, kind, fields }),
        headers: { 'Content-Type': 'application/json', 'X-Hum-Session': token, ...headers },
      });
      const frame = await res.json();
      assert.equal(res.status, status, JSON.stringify(frame));
      return frame;
    } };
  };
}

test('SSR and replay isolation across two live documents', async t => {
  const open = await documents(t, 'counter');
  const [a, b] = await Promise.all([open(), open()]);
  assert.match(a.html, /<output[^>]*>0<\/output>/);
  const add = +a.html.match(/data-hum-click="(\d+)"[^>]*>Add one/)[1];
  const first = await a.event('0', add, 'click');
  assert.match(first.html, /<output[^>]*>1<\/output>/);
  assert.equal(first.revision, '1');
  assert.deepEqual(await a.event('0', add, 'click', [], 409), first);
  assert.deepEqual(await a.event('1', add, 'submit', [], 409), first);
  assert.deepEqual(await a.event('1', 4294967295, 'click', [], 409), first);
  assert.deepEqual(await b.event('0', add, 'click'), first);
  await a.event('1', add, 'click', [], 403, { Origin: 'https://other.example' });
  await a.event('1', add, 'click', [], 410, { 'X-Hum-Session': 'expired' });
  await a.event('1', add, 'click', [['a', '\0']], 400);
  // Each em dash takes three bytes in UTF-8 but only one UTF-16 code unit.
  await a.event('1', add, 'click', [['a', '—'.repeat(22000)]], 413);
  assert.match((await a.event('1', add, 'click')).html, /<output[^>]*>2<\/output>/);
});

test('navigation shares revision and kind checks; malformed routes never select a task', async t => {
  const open = await documents(t, 'desk');
  const page = await open();
  const slot = +page.html.match(/data-hum-navigate="(\d+)"/)[1];
  const to = url => [['url', url]];
  await page.event('0', slot, 'click', [], 409);
  const one = await page.event('0', slot, 'navigate', to('/tasks/1'));
  assert.match(one.html, />Task #1</);
  assert.deepEqual(await page.event('0', slot, 'navigate', to('/tasks/2'), 409), one);
  let revision = one.revision;
  for (const url of ['/tasks/1%2F2', '/tasks/%ff', '/tasks/4294967296', '/?state=open&state=done', '/unknown']) {
    const frame = await page.event(revision, slot, 'navigate', to(url));
    assert.match(frame.html, />Page not found</);
    assert.doesNotMatch(frame.html, /data-hum-change/);
    revision = frame.revision;
  }
  const restored = await page.event(revision, slot, 'navigate', to('/'));
  assert.equal((restored.html.match(/data-hum-change/g) ?? []).length, 5);
  const add = +restored.html.match(/data-hum-submit="(\d+)"/)[1];
  const invalid = await page.event(restored.revision, add, 'submit', [['title', 'ambiguous'], ['title', 'second']]);
  assert.match(invalid.html, /aria-invalid="true"/);
  assert.doesNotMatch(invalid.html, /ambiguous/);
});

test('form fields cannot turn into markup, a second event or a double-decoded escape', async t => {
  const open = await documents(t, 'desk');
  const page = await open();
  const add = +page.html.match(/data-hum-submit="(\d+)"/)[1];
  const frame = await page.event('0', add, 'submit', [['title', 'Draft — <img src=x>\t%0A\n0\t1\tclick & save']]);
  assert.equal(frame.revision, '1');
  assert.match(frame.html, /Draft — &lt;img src=x&gt;&#9;%0A&#10;0&#9;1&#9;click &amp; save/);
  assert.doesNotMatch(frame.html, /<img/);
  assert.deepEqual(await page.event('0', add, 'submit', [], 409), frame);
});
