import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {authenticationEvidence, exchange, expectRows, expectPage, fixture, nativeTiming, serverTiming, splitBudget, summary} from './client.mjs';

// Exercise the real HTTP reader, not just assertions on decoded values.
// A partial successful reply or redirect must never become a latency sample.
test('HTTP failures abort rather than accepting truncated or redirected responses', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, {location: '/valid'}).end(); return; }
    if (req.url === '/timed') res.setHeader('Server-Timing', 'pool;dur=0.000, sql;dur=1.245, commit;dur=3.004');
    res.writeHead(200, {'content-type': 'application/json', 'content-length': req.url === '/short' ? '8' : '2', connection: 'close'}).end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const a = new http.Agent({keepAlive: true});
  const opts = {type: 'application/json', check: text => expectRows(text, [])};
  try {
    await exchange(a, 'GET', `${url}/valid`, 200, opts, true);
    await assert.rejects(exchange(a, 'GET', `${url}/timed`, 200, opts, true), /Unexpected native Server-Timing/);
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

test('session evidence binds each TLS backend PID to its negotiated authentication receipt and the only host rule', () => {
  const sessions = [11, 12, 13].map(pid => ({pid, usename:'bench', address:'127.0.0.1', ssl:true, version:'TLSv1.3'}));
  const receipts = sessions.map(({pid}) => ({pid, system_user:'scram-sha-256:bench'}));
  const rule = {type:'hostssl', database:['native'], user_name:['bench'], address:'127.0.0.1', netmask:'255.255.255.255', auth_method:'scram-sha-256', error:null};
  assert.equal(authenticationEvidence(sessions, receipts, [rule]).verified_sessions, 3);
  for (const [rows, records, rules] of [[sessions, receipts.slice(1), [rule]], [sessions, receipts, [rule, {...rule, auth_method:'trust'}]],
    [sessions.slice(1), receipts, [rule]], [sessions, [...receipts, {...receipts[0],pid:14}], [rule]],
    [[...sessions.slice(1), {...sessions[0],pid:14}], [...receipts, {...receipts[0],pid:14}], [rule]],
    [sessions, receipts.map(r => ({...r,system_user:null})), [rule]], [sessions, receipts, [{...rule, database:['all']}]],
    [[...sessions.slice(1), {...sessions[0], ssl:false}], receipts, [rule]], [[sessions[0], sessions[0], sessions[1]], receipts, [rule]]]) {
    assert.throws(() => authenticationEvidence(rows, records, rules));
  }
});

test('measured hosted timing preserves zero and converts fractional milliseconds to microseconds', () => {
  const headers = [...Array(18).fill('queue;dur=0, worker;dur=1.245'), 'queue;dur=5, worker;dur=0', 'queue;dur=3, worker;dur=2'];
  assert.deepEqual(serverTiming(headers), {queue:{p50_us:0, p95_us:3000, p99_us:5000}, worker:{p50_us:1245, p95_us:1245, p99_us:2000}});
  for (const value of [undefined, 'queue;dur=1', 'queue;dur=-1, worker;dur=2', 'queue;dur=1, worker;dur=NaN']) {
    assert.throws(() => serverTiming([...headers, value]));
  }
});
test('service and batch responses require all four native stages on every sample', () => {
  const current = 'pool;dur=0.000, sql;dur=1.245, commit;dur=3.004, app;dur=0.123';
  assert.deepEqual(nativeTiming([current, 'pool;dur=3.021, sql;dur=0.304, commit;dur=0.125, app;dur=0.456']), {
    pool:{p50_us:0,p95_us:3021,p99_us:3021}, sql:{p50_us:304,p95_us:1245,p99_us:1245},
    commit:{p50_us:125,p95_us:3004,p99_us:3004}, app:{p50_us:123,p95_us:456,p99_us:456},
  });
  assert.throws(() => nativeTiming([]));
  for (const value of [undefined, current.split(', app')[0], current.replace('commit', 'rollback'), current.replace('1.245', '-1.245'),
    current.replace('0.000', '0.0001'), current.replace('sql', 'pool'), current + ', commit;dur=1.999']) {
    assert.throws(() => nativeTiming([current, value]));
  }
  for (const value of [current.replace('0.123', '0.12'), current.replace('0.123', '-0.123'), current + ', app;dur=0.123',
    current.replace('commit;dur=3.004, app;dur=0.123', 'app;dur=0.123, commit;dur=3.004')]) {
    assert.throws(() => nativeTiming([value]));
  }
});

test('unattributed time keeps request order until subtraction, not the difference of percentiles', () => {
  const header = sql => `pool;dur=0.000, sql;dur=${sql}, commit;dur=0.002, app;dur=0.001`;
  const samples = [header('0.090'), header('0.001'), header('0.011')];
  const elapsed = [100, 50, 25];
  assert.deepEqual(nativeTiming(samples, elapsed).outside, {p50_us:11, p95_us:46, p99_us:46});
  assert.deepEqual(elapsed, [100, 50, 25]);
  assert.throws(() => nativeTiming(samples, [100, 50]));
  assert.throws(() => nativeTiming(samples, [1, 50, 25]));
});

test('throughput counts HTTP requests; percentiles use nearest rank', () => {
  assert.deepEqual(summary([50, 5, 20, 10], 0.5), {
    requests: 4, seconds: 0.5, requests_per_second: 8, p50_us: 10, p95_us: 50, p99_us: 50,
  });
});
