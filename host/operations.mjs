import { randomBytes } from 'node:crypto';
import { request as httpPost } from 'node:http';
import { request as httpsPost } from 'node:https';
import { isIPv4 } from 'node:net';
import { error } from './worker.mjs';

const endpoint = '/_hum/metrics';
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const milliseconds = n => Math.round(n * 1000) / 1000;

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const recoveryMetrics = {attempts:'recovery_attempts', failures:'recovery_failures', recoveries:'recoveries'};
const zeroTrace = '0'.repeat(32), zeroSpan = '0'.repeat(16);
const parent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

// One entropy draw for both IDs. Neither W3C field may be all zeroes.
function spanIds() {
  let ids;
  do { ids = randomBytes(24).toString('hex'); } while (ids.startsWith(zeroTrace) || ids.endsWith(zeroSpan));
  return ids;
}

// Direct requests only: never consult proxy settings, follow redirects, or send credentials.
function traceEndpoint(value) {
  const invalid = () => error(400, 'Expected a local HTTP or verified HTTPS OTLP traces URL without credentials, query or fragment.');
  if (typeof value !== 'string' || !/^https?:\/\//.test(value) || /[\s\\?#]/.test(value)) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!url.hostname || url.username || url.password || url.port === '0') throw invalid();
  if (url.protocol === 'http:') {
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    if (!(url.hostname === '[::1]' || (isIPv4(url.hostname) && url.hostname.startsWith('127.')))) throw invalid();
  }
  return url;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function exporter(value, instanceId) {
  const url = traceEndpoint(value), post = url.protocol === 'https:' ? httpsPost : httpPost;
  const resource = {attributes:[{key:'service.name', value:{stringValue:'hum'}}]};
  if (instanceId !== undefined) resource.attributes.push({key:'service.instance.id', value:{stringValue:instanceId}});
  const queue = [], capacity = 128, batchSize = 32;
  let active = 0, flight, timer, request, draining = false, expired = false;
  let openResponses = 0, responsesClosed;
  let exported = 0, dropped = 0, failures = 0;
  function send(spans) {
    const body = JSON.stringify({resourceSpans:[{resource,
      scopeSpans:[{scope:{name:'hum.host'}, spans}]}]});
    return new Promise((resolve, reject) => {
      const req = post(url, {method:'POST', agent:false, rejectUnauthorized:true,
        headers:{'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body)}}, res => {
        res.once('error', reject);
        if (res.statusCode !== 200 || !/^application\/json\s*(?:;|$)/i.test(res.headers['content-type'] ?? '')) {
          req.destroy(); reject(); return;
        }
        let bytes = 0, text = '';
        res.setEncoding('utf8').on('data', chunk => {
          if ((bytes += Buffer.byteLength(chunk)) > 8192) { req.destroy(); reject(); }
          else text += chunk;
        }).on('end', () => {
          try {
            const ack = JSON.parse(text);
            if (!isObject(ack)) { reject(); return; }
            const partial = ack.partialSuccess;
            if (partial != null && (!isObject(partial) || (partial.errorMessage != null && typeof partial.errorMessage !== 'string'))) {
              reject(); return;
            }
            const rejected = partial?.rejectedSpans ?? 0;
            const n = typeof rejected === 'string' && /^\d+$/.test(rejected) ? Number(rejected) : rejected;
            if (!Number.isInteger(n) || n < 0 || n > spans.length) reject(); else resolve(n);
          } catch { reject(); }
        });
      }).once('upgrade', (_res, socket) => { socket.destroy(); reject(); }).once('error', reject);
      request = req;
      req.end(body);
    });
  }
  function schedule() {
    if (timer || flight || !queue.length || draining) return;
    timer = setTimeout(() => { timer = undefined; pump(); }, 50).unref();
  }
  function pump() {
    const spans = queue.splice(0, batchSize);
    active = spans.length;
    const deadline = setTimeout(() => request?.destroy(new Error('Export timeout')), 1000).unref();
    flight = send(spans).then(n => {
      exported += spans.length - n; dropped += n; if (n) failures++;
    }, () => { failures++; dropped += spans.length; }).finally(() => {
      clearTimeout(deadline);
      active = 0; request = flight = undefined;
      schedule();
    });
  }
  return {
    enter() { openResponses++; },
    record(trace, method, status, outcome, startNs, elapsed) {
      if (--openResponses === 0) responsesClosed?.();
      if (expired || queue.length + active >= capacity) { dropped++; return; }
      const attributes = [{key:'http.request.method', value:{stringValue:method}},
        {key:'hum.request_id', value:{stringValue:trace.requestId}}, {key:'hum.outcome', value:{stringValue:outcome}}];
      if (status !== undefined) attributes.push({key:'http.response.status_code', value:{intValue:String(status)}});
      if (trace.queueMs !== undefined) attributes.push({key:'hum.queue_ms', value:{doubleValue:milliseconds(trace.queueMs)}});
      if (trace.queueAbandonedMs !== undefined) attributes.push({key:'hum.queue_abandoned_ms', value:{doubleValue:milliseconds(trace.queueAbandonedMs)}});
      if (trace.workerMs !== undefined) attributes.push({key:'hum.worker_ms', value:{doubleValue:milliseconds(trace.workerMs)}});
      if (trace.sqlMs !== undefined) attributes.push({key:'hum.sql_ms', value:{doubleValue:milliseconds(trace.sqlMs)}});
      if (trace.finishMs !== undefined) attributes.push({key:trace.finishOperation === 'commit' ? 'hum.commit_ms' : 'hum.rollback_ms',
        value:{doubleValue:milliseconds(trace.finishMs)}});
      queue.push({traceId:trace.traceId, spanId:trace.spanId, parentSpanId:trace.parentSpanId, flags:trace.parentSpanId ? 0x301 : 1,
        kind:2, name:method, startTimeUnixNano:String(startNs), endTimeUnixNano:String(startNs + BigInt(Math.round(elapsed * 1e6))),
        status:{code:status >= 500 || outcome === 'disconnected' ? 2 : 0}, attributes});
      schedule();
    },
    metrics(lines) {
      lines.push('# TYPE hum_otlp_spans_exported_total counter', `hum_otlp_spans_exported_total ${exported}`,
        '# TYPE hum_otlp_spans_dropped_total counter', `hum_otlp_spans_dropped_total ${dropped}`,
        '# TYPE hum_otlp_export_failures_total counter', `hum_otlp_export_failures_total ${failures}`,
        '# TYPE hum_otlp_spans_pending gauge', `hum_otlp_spans_pending ${active + queue.length}`);
    },
    async flush(ms) {
      draining = true; clearTimeout(timer);
      const deadline = setTimeout(() => {
        expired = true; dropped += queue.length; queue.length = 0;
        responsesClosed?.();
        request?.destroy(new Error('Export deadline'));
      }, Math.min(ms, 1000));
      try {
        // server.close can run before the final ServerResponse close event,
        // notably for an SSE socket destroyed during shutdown.
        if (openResponses) await new Promise(resolve => { responsesClosed = resolve; });
        while (!expired && (flight || queue.length)) { if (!flight) pump(); await flight; }
      } finally { clearTimeout(deadline); responsesClosed = undefined; }
    },
  };
}

// Increment a single bin on the request path; accumulate buckets at scrape time.
function histogram() {
  const bins = new Float64Array(bounds.length + 1);
  let sum = 0;
  return {
    observe(seconds) {
      let i = 0;
      while (i < bounds.length && seconds > bounds[i]) i++;
      bins[i]++;
      sum += seconds;
    },
    render(lines, name, label = '') {
      let count = 0;
      const prefix = label && `${label},`;
      for (let i = 0; i < bins.length; i++) {
        count += bins[i];
        lines.push(`${name}_bucket{${prefix}le="${bounds[i] ?? '+Inf'}"} ${count}`);
      }
      const suffix = label && `{${label}}`;
      lines.push(`${name}_count${suffix} ${count}`, `${name}_sum${suffix} ${sum}`);
    },
  };
}

// Request labels are closed vocabularies. Only the separate info gauge identifies a replica.
function registry(instanceId) {
  const requests = new Map(), outcomes = new Map();
  const duration = histogram();
  const stages = {queue: histogram(), queue_abandoned: histogram(), worker: histogram(), sql: histogram(), commit: histogram(), rollback: histogram()};
  let active = 0;
  return {
    enter() { active++; },
    record(method, status, outcome, seconds, trace) {
      active--;
      const label = `method="${method}",status="${status}"`;
      requests.set(label, (requests.get(label) ?? 0) + 1);
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      duration.observe(seconds);
      if (trace.queueMs !== undefined) stages.queue.observe(trace.queueMs / 1000);
      if (trace.queueAbandonedMs !== undefined) stages.queue_abandoned.observe(trace.queueAbandonedMs / 1000);
      if (trace.workerMs !== undefined) stages.worker.observe(trace.workerMs / 1000);
      if (trace.sqlMs !== undefined) stages.sql.observe(trace.sqlMs / 1000);
      if (trace.finishMs !== undefined) stages[trace.finishOperation].observe(trace.finishMs / 1000);
    },
    render({admitted, limit, queued}, dependencies, traces) {
      const name = 'hum_http_request_duration_seconds', stageName = 'hum_http_stage_duration_seconds';
      const lines = ['# TYPE hum_http_requests_in_flight gauge', `hum_http_requests_in_flight ${active}`,
        '# TYPE hum_http_admitted gauge', `hum_http_admitted ${admitted}`,
        '# TYPE hum_http_queued gauge', `hum_http_queued ${queued}`,
        '# TYPE hum_http_admission_limit gauge', `hum_http_admission_limit ${limit}`,
        '# TYPE hum_http_requests_total counter'];
      for (const [labels, total] of requests) lines.push(`hum_http_requests_total{${labels}} ${total}`);
      lines.push('# TYPE hum_http_outcomes_total counter');
      for (const [outcome, total] of outcomes) lines.push(`hum_http_outcomes_total{outcome="${outcome}"} ${total}`);
      lines.push(`# TYPE ${name} histogram`);
      duration.render(lines, name);
      lines.push(`# TYPE ${stageName} histogram`);
      for (const [stage, hist] of Object.entries(stages)) hist.render(lines, stageName, `stage="${stage}"`);
      const {worker, sql, redis, recoveryCounts, lastHealthy} = dependencies();
      lines.push('# TYPE hum_dependency_up gauge', `hum_dependency_up{dependency="worker"} ${Number(worker)}`);
      if (sql !== undefined) lines.push(`hum_dependency_up{dependency="sql"} ${Number(sql)}`);
      if (redis !== undefined) lines.push(`hum_dependency_up{dependency="redis"} ${Number(redis)}`);
      for (const key in recoveryMetrics) {
        const suffix = recoveryMetrics[key] + '_total', name = 'hum_dependency_' + suffix;
        let total = 0;
        lines.push(`# TYPE ${name} counter`);
        for (const dependency in recoveryCounts) {
          const count = recoveryCounts[dependency][key];
          lines.push(`${name}{dependency="${dependency}"} ${count}`);
          total += count;
        }
        lines.push(`# TYPE hum_${suffix} counter`, `hum_${suffix} ${total}`);
      }
      lines.push('# TYPE hum_last_healthy_timestamp_seconds gauge', `hum_last_healthy_timestamp_seconds ${lastHealthy}`);
      if (instanceId !== undefined) lines.push('# TYPE hum_instance_info gauge', `hum_instance_info{instance_id="${instanceId}"} 1`);
      traces?.metrics(lines);
      return lines.join('\n') + '\n';
    },
  };
}

export function createOperations({metrics, log, sessions, saturation, dependencies, otlpTracesUrl, instanceId}) {
  if (instanceId !== undefined && (typeof instanceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(instanceId)))
    throw error(400, 'Expected HUM_INSTANCE_ID to be 1–64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit.');
  const stats = metrics ? registry(instanceId) : null;
  const traces = otlpTracesUrl === undefined ? null : exporter(otlpTracesUrl, instanceId);
  return {
    flush: ms => traces?.flush(ms),
    start(req, res, path, route) {
      const measure = stats && path !== endpoint;
      const exportSpan = traces && !(stats && path === endpoint);
      const recording = log || exportSpan;
      const ids = recording ? spanIds() : randomBytes(16).toString('hex');
      const trace = {requestId: recording ? ids.slice(0, 32) : ids, route, statements: log ? 0 : undefined, measureSql: !!(recording || measure)};
      res.setHeader('X-Request-ID', trace.requestId);
      if (recording) {
        trace.traceId = trace.requestId;
        trace.spanId = ids.slice(32);
        res.setHeader('traceparent', `00-${trace.traceId}-${trace.spanId}-01`);
      }
      if (recording || measure) {
        const start = performance.now();
        const startNs = exportSpan && BigInt(Date.now()) * 1_000_000n;
        if (exportSpan) traces.enter();
        measure && stats.enter();
        res.once('close', () => {
          const disconnected = res.statusCode !== 101 && !res.writableFinished;
          const status = disconnected ? 499 : res.statusCode;
          const outcome = disconnected ? 'disconnected' : status >= 500 ? 'server_error' : status >= 400 ? 'client_error' :
            status >= 300 ? 'redirect' : 'success';
          const method = methods.has(req.method) ? req.method : 'OTHER';
          const end = performance.now(), elapsed = end - start;
          if (disconnected && trace.queued !== undefined && trace.queueMs === undefined) trace.queueAbandonedMs = end - trace.queued;
          if (measure) stats.record(method, status, outcome, elapsed / 1000, trace);
          if (exportSpan) traces.record(trace, method, disconnected && !res.headersSent ? undefined : res.statusCode, outcome, startNs, elapsed);
          if (log) {
            const entry = {event: 'request', requestId: trace.requestId, traceId: trace.traceId, spanId: trace.spanId,
              method, route: trace.route, status, outcome, ms: milliseconds(elapsed), sessions: sessions.size};
            if (trace.parentSpanId) entry.parentSpanId = trace.parentSpanId;
            if (instanceId !== undefined) entry.instanceId = instanceId;
            if (trace.queueAbandonedMs !== undefined) entry.queueAbandonedMs = milliseconds(trace.queueAbandonedMs);
            if (trace.queueMs !== undefined) {
              entry.queueMs = milliseconds(trace.queueMs);
              entry.statements = trace.statements;
            }
            if (trace.workerMs !== undefined) entry.workerMs = milliseconds(trace.workerMs);
            if (trace.sqlMs !== undefined) entry.sqlMs = milliseconds(trace.sqlMs);
            if (trace.finishMs !== undefined) {
              entry.finishMs = milliseconds(trace.finishMs);
              entry.finishOperation = trace.finishOperation;
            }
            log(entry);
          }
        });
      }
      return trace;
    },
    // Called only after proxy authentication and explicit operator opt-in.
    continueTrace(req, res, trace) {
      const values = req.headersDistinct.traceparent;
      if (!trace.spanId || values?.length !== 1 || values[0].length !== 55) return;
      const match = parent.exec(values[0]);
      if (!match || match[1] === zeroTrace || match[2] === zeroSpan) return;
      trace.traceId = match[1];
      trace.parentSpanId = match[2];
      res.setHeader('traceparent', `00-${trace.traceId}-${trace.spanId}-01`);
    },
    reply(res, trace, reply) {
      if (reply.route) trace.route = reply.route;
      res.setHeader('Server-Timing', `queue;dur=${milliseconds(trace.queueMs)}, worker;dur=${milliseconds(trace.workerMs)}`);
    },
    scrape(req, res, path) {
      if (!stats || path !== endpoint) return false;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        throw error(405, 'Method not allowed.');
      }
      res.writeHead(200, {'Content-Type': 'text/plain; version=0.0.4; charset=utf-8'});
      res.end(req.method === 'HEAD' ? undefined : stats.render(saturation(), dependencies, traces));
      return true;
    },
  };
}
