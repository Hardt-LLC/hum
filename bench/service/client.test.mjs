import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {exchange, expectRows, expectPage, fixture, splitBudget, summary} from './client.mjs';

// Exercise the real HTTP reader, not just assertions on decoded values.
// A partial successful reply or redirect must never become a latency sample.
test('HTTP failures abort rather than accepting truncated or redirected responses', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, {location: '/valid'}).end(); return; }
    res.writeHead(200, {'content-type': 'application/json', 'content-length': req.url === '/short' ? '8' : '2', connection: 'close'}).end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const a = new http.Agent({keepAlive: true});
  const opts = {type: 'application/json', check: text => expectRows(text, [])};
  try {
    await exchange(a, 'GET', `${url}/valid`, 200, opts);
    await assert.rejects(exchange(a, 'GET', `${url}/short`, 200, opts));
    await assert.rejects(exchange(a, 'GET', `${url}/redirect`, 200, opts), /expected 200, got 302/);
  } finally { a.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test('a stale update, surviving deletion or wrong row order is not a successful read', () => {
  const item = {id: 23, body: 'before'};
  assert.throws(() => expectRows(JSON.stringify([item]), [{...item, body: 'after'}]));
  assert.throws(() => expectRows(JSON.stringify([item]), []));
  assert.throws(() => expectRows(JSON.stringify(fixture.toReversed()), fixture));
  expectRows(JSON.stringify([{body: 'before', id: 23}]), [item]);
});

test('an unescaped title in an otherwise correct page fails validation', () => {
  const row = {id: 9, body: '<mark> & "\''};
  const head = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><link rel="icon" href="data:,"></head><body><div id="hum-root"><ul>';
  const tail = '</ul></div></body></html>';
  const check = expectPage([row]);
  check(`${head}<li>9: &lt;mark&gt; &amp; &quot;&#39;</li>${tail}`);
  assert.throws(() => check(`${head}<li>9: ${row.body}</li>${tail}`));
});

test('split evidence requires exactly two local readers and one local writer, irrespective of session order', () => {
  const reader = {application_name: 'hum-native-reader', local: true};
  const writer = {application_name: 'hum-native-writer', local: true};
  assert.deepEqual(splitBudget([reader, writer, reader]), {writer_connections: 1, reader_connections: 2, database_transport: 'unix'});
  const tcp = [reader, writer, reader].map(s => ({...s, local:false}));
  assert.equal(splitBudget(tcp, 'tcp').database_transport, 'tcp');
  assert.throws(() => splitBudget([reader, ...tcp.slice(1)], 'tcp'));
  for (const sessions of [[reader, writer], [reader, reader, writer, writer], [reader, writer, writer],
    [reader, reader, {...writer, local: false}], [reader, reader, {application_name: 'hum-native', local: true}],
    [reader, reader, writer, {application_name: '', local: true}]]) {
    assert.throws(() => splitBudget(sessions));
  }
});

test('throughput counts HTTP requests; percentiles use nearest rank', () => {
  assert.deepEqual(summary([50, 5, 20, 10], 0.5), {
    requests: 4, seconds: 0.5, requests_per_second: 8, p50_us: 10, p95_us: 50, p99_us: 50,
  });
});
