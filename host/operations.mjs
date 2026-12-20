import { randomBytes } from 'node:crypto';
import { error } from './worker.mjs';

const endpoint = '/_hum/metrics';
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const milliseconds = n => Math.round(n * 1000) / 1000;

// No URL, account, trace ID or other user-controlled label in a time series.
function registry() {
  const requests = new Map();
  const buckets = new Float64Array(bounds.length);
  let active = 0, count = 0, duration = 0;
  return {
    enter() { active++; },
    record(method, status, seconds) {
      active--;
      const label = `method="${method}",status="${status}"`;
      requests.set(label, (requests.get(label) ?? 0) + 1);
      count++;
      duration += seconds;
      for (let i = bounds.length - 1; i >= 0 && bounds[i] >= seconds; i--) buckets[i]++;
    },
    render() {
      const name = 'hum_http_request_duration_seconds';
      const lines = ['# TYPE hum_http_requests_in_flight gauge', `hum_http_requests_in_flight ${active}`,
        '# TYPE hum_http_requests_total counter'];
      for (const [labels, total] of requests) lines.push(`hum_http_requests_total{${labels}} ${total}`);
      lines.push(`# TYPE ${name} histogram`);
      bounds.forEach((limit, i) => lines.push(`${name}_bucket{le="${limit}"} ${buckets[i]}`));
      lines.push(`${name}_bucket{le="+Inf"} ${count}`, `${name}_count ${count}`, `${name}_sum ${duration}`);
      return lines.join('\n') + '\n';
    },
  };
}

export function createOperations({metrics, log, sessions}) {
  const stats = metrics ? registry() : null;
  return {
    start(req, res, path, route) {
      const trace = {requestId: randomBytes(16).toString('hex'), route, statements: 0, measureSql: !!log};
      res.setHeader('X-Request-ID', trace.requestId);
      const measure = stats && path !== endpoint;
      if (log || measure) {
        const start = performance.now();
        measure && stats.enter();
        res.once('close', () => {
          const status = res.statusCode === 101 || res.writableFinished ? res.statusCode : 499;
          const elapsed = performance.now() - start;
          if (measure) stats.record(req.method, status, elapsed / 1000);
          if (log) {
            const entry = {event: 'request', requestId: trace.requestId, method: req.method,
              route: trace.route, status, ms: milliseconds(elapsed), sessions: sessions.size};
            if (trace.workerMs !== undefined) {
              entry.queueMs = milliseconds(trace.queueMs);
              entry.workerMs = milliseconds(trace.workerMs);
              entry.statements = trace.statements;
              if (trace.sqlMs !== undefined) entry.sqlMs = milliseconds(trace.sqlMs);
              if (trace.finishMs !== undefined) entry.finishMs = milliseconds(trace.finishMs);
            }
            log(entry);
          }
        });
      }
      return trace;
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
      res.end(req.method === 'HEAD' ? undefined : stats.render());
      return true;
    },
  };
}
