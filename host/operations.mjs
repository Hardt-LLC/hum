import { randomBytes } from 'node:crypto';
import { error } from './worker.mjs';

const endpoint = '/_hum/metrics';
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const milliseconds = n => Math.round(n * 1000) / 1000;

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const zeroTrace = '0'.repeat(32), zeroSpan = '0'.repeat(16);
const parent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

// One entropy draw for both IDs. Neither W3C field may be all zeroes.
function spanIds() {
  let ids;
  do { ids = randomBytes(24).toString('hex'); } while (ids.startsWith(zeroTrace) || ids.endsWith(zeroSpan));
  return ids;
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

// Only closed vocabularies enter time series. Never label by route or ID.
function registry() {
  const requests = new Map(), outcomes = new Map();
  const duration = histogram();
  const stages = {queue: histogram(), worker: histogram(), sql: histogram(), commit: histogram(), rollback: histogram()};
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
      if (trace.workerMs !== undefined) stages.worker.observe(trace.workerMs / 1000);
      if (trace.sqlMs !== undefined) stages.sql.observe(trace.sqlMs / 1000);
      if (trace.finishMs !== undefined) stages[trace.finishOperation].observe(trace.finishMs / 1000);
    },
    render({admitted, limit}) {
      const name = 'hum_http_request_duration_seconds', stageName = 'hum_http_stage_duration_seconds';
      const lines = ['# TYPE hum_http_requests_in_flight gauge', `hum_http_requests_in_flight ${active}`,
        '# TYPE hum_http_admitted gauge', `hum_http_admitted ${admitted}`,
        '# TYPE hum_http_admission_limit gauge', `hum_http_admission_limit ${limit}`,
        '# TYPE hum_http_requests_total counter'];
      for (const [labels, total] of requests) lines.push(`hum_http_requests_total{${labels}} ${total}`);
      lines.push('# TYPE hum_http_outcomes_total counter');
      for (const [outcome, total] of outcomes) lines.push(`hum_http_outcomes_total{outcome="${outcome}"} ${total}`);
      lines.push(`# TYPE ${name} histogram`);
      duration.render(lines, name);
      lines.push(`# TYPE ${stageName} histogram`);
      for (const [stage, hist] of Object.entries(stages)) hist.render(lines, stageName, `stage="${stage}"`);
      return lines.join('\n') + '\n';
    },
  };
}

export function createOperations({metrics, log, sessions, saturation}) {
  const stats = metrics ? registry() : null;
  return {
    start(req, res, path, route) {
      const measure = stats && path !== endpoint;
      const ids = log ? spanIds() : randomBytes(16).toString('hex');
      const trace = {requestId: log ? ids.slice(0, 32) : ids, route, statements: 0, measureSql: !!(log || measure)};
      res.setHeader('X-Request-ID', trace.requestId);
      if (log) {
        trace.traceId = trace.requestId;
        trace.spanId = ids.slice(32);
        res.setHeader('traceparent', `00-${trace.traceId}-${trace.spanId}-01`);
      }
      if (log || measure) {
        const start = performance.now();
        measure && stats.enter();
        res.once('close', () => {
          const disconnected = res.statusCode !== 101 && !res.writableFinished;
          const status = disconnected ? 499 : res.statusCode;
          const outcome = disconnected ? 'disconnected' : status >= 500 ? 'server_error' : status >= 400 ? 'client_error' :
            status >= 300 ? 'redirect' : 'success';
          const method = methods.has(req.method) ? req.method : 'OTHER';
          const elapsed = performance.now() - start;
          if (measure) stats.record(method, status, outcome, elapsed / 1000, trace);
          if (log) {
            const entry = {event: 'request', requestId: trace.requestId, traceId: trace.traceId, spanId: trace.spanId,
              method, route: trace.route, status, outcome, ms: milliseconds(elapsed), sessions: sessions.size};
            if (trace.parentSpanId) entry.parentSpanId = trace.parentSpanId;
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
      if (values?.length !== 1 || values[0].length !== 55) return;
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
      res.end(req.method === 'HEAD' ? undefined : stats.render(saturation()));
      return true;
    },
  };
}
