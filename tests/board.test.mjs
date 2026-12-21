import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

test('guests cannot subscribe or mutate through the publishing routes', async t => {
  const client = await testClient(t);
  assert.equal((await client.request('/board/events')).status, 401);
  assert.equal((await client.json('POST', '/board/tasks', {title:'Unpublished'})).status, 401);
  assert.equal((await client.form('/board/tasks/1', {done:true})).status, 401);
  assert.equal((await (await client.request('/api/tasks/1')).json()).done, false);
  assert.ok(!(await (await client.request('/api/tasks')).json()).some(task => task.title === 'Unpublished'));
});

test('a task submitted in the browser can be completed through the API', async t => {
  const client = await testClient(t);
  const title = 'Review A+B & C';
  const created = await client.form('/tasks', {title});
  assert.equal(created.status, 303);
  assert.equal(created.headers.get('location'), '/');
  const list = await client.request('/api/tasks?state=open');
  const task = (await list.json()).find(item => item.title === title);
  assert.ok(task);
  const update = await client.json('PATCH', `/api/tasks/${task.id}`, {done: true});
  assert.equal(update.status, 200);
  assert.deepEqual(await update.json(), {...task, done: true});
  const done = await client.request('/api/tasks?state=done');
  assert.ok((await done.json()).some(item => item.id === task.id));
});
