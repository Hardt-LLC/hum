import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { testClient } from '../host/testing.mjs';

const pkg = existsSync(new URL('../host/new.mjs', import.meta.url)) ? 'examples/api' : 'app';

test('competing editors cannot silently replace, delete or resurrect a newer record', async t => {
  const {json, request} = await testClient(t, {pkg});
  const path = '/records/cover';
  assert.equal((await request(path)).status, 404);
  assert.equal((await json('POST', path, {body: 'draft', revision: 9})).status, 422);
  assert.equal((await json('POST', path, {body: 'draft'})).status, 201);
  assert.equal((await json('POST', path, {body: 'replacement'})).status, 409);
  const edits = await Promise.all(['north', 'south'].map(body => json('PUT', path, {body, revision: 1})));
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  const saved = {key: 'cover', body: edits[0].ok ? 'north' : 'south', revision: 2};
  assert.equal((await json('DELETE', path, {revision: 1})).status, 409);
  assert.deepEqual(await (await request(path)).json(), saved);
  assert.equal((await json('DELETE', path, {revision: 2})).status, 204);
  assert.equal((await request(path)).status, 404);
  assert.equal((await json('POST', path, {body: 'resurrect'})).status, 409);
});

test('record writes require exact path keys and a closed JSON object', async t => {
  const {json, form, request} = await testClient(t, {pkg});
  const path = '/records/story';
  assert.equal((await form(path, {body: 'not JSON'})).status, 415);
  const missing = await json('POST', `${path}?body=from-query`, {});
  assert.equal(missing.status, 422);
  assert.equal((await missing.json()).field, 'body');
  assert.equal((await request(path)).status, 404);
  assert.equal((await json('POST', path, {body: 'draft'})).status, 201);
  for (const revision of [null, '1', false, 0, 2147483648]) {
    const reply = await json('PUT', path, {body: 'wrong', revision});
    assert.equal(reply.status, 422);
    assert.equal((await reply.json()).field, 'revision');
  }
  for (const [target, field] of [['/records/%20story', 'key'], [`${path}/move/copied%20`, 'target']]) {
    const reply = await json('POST', target, field === 'key' ? {body: 'shadow'} : {revision: 1});
    assert.equal(reply.status, 400);
    assert.equal((await reply.json()).field, field);
  }
  assert.deepEqual(await (await request(path)).json(), {key: 'story', body: 'draft', revision: 1});
});

test('moving to an occupied key rolls back removal of the original', async t => {
  const {json, request} = await testClient(t, {pkg});
  const path = '/records/one';
  const body = "Kay's ? #1; café\nsecond line";
  assert.equal((await json('POST', path, {body})).status, 201);
  assert.equal((await json('POST', '/records/two', {body: 'keep'})).status, 201);
  const move = target => json('POST', `${path}/move/${target}`, {revision: 1});
  assert.equal((await move('two')).status, 409);
  assert.deepEqual(await (await request(path)).json(), {key: 'one', body, revision: 1});
  assert.equal((await move('three')).status, 201);
  assert.equal((await request(path)).status, 404);
  assert.deepEqual(await (await request('/records/three')).json(), {key: 'three', body, revision: 1});
  assert.deepEqual(await (await request('/records/two')).json(), {key: 'two', body: 'keep', revision: 1});
});
