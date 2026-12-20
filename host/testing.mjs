import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from './server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultPackage = existsSync(join(root, 'host/new.mjs')) ? 'examples/server' : 'app';

// Each test owns a real host and worker. Never inherit production database,
// authentication or adapter settings from the shell running the tests.
export async function testClient(t, {pkg = defaultPackage, ...options} = {}) {
  if (typeof pkg !== 'string' || !/^[a-zA-Z_]\w*(?:\/[a-zA-Z_]\w*)*$/.test(pkg)) throw new TypeError('Invalid Hum package.');
  const css = join(root, pkg, 'app.css');
  const server = createServer({database: ':memory:', ...options, command: join(root, 'hum'),
    args: ['worker', pkg], css: existsSync(css) ? css : undefined});
  t.after(() => server.drain());
  await server.probe();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(target, init) {
    // Fetch normalizes dot segments before dispatch. Never silently send a
    // write to a different route, or forward headers to a different origin.
    if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') ||
        /[^\x21-\x7e]|[#\\]/.test(target) || new URL(origin + target).href !== origin + target) {
      throw new TypeError('Expected an encoded local request target.');
    }
    return fetch(origin + target, {...init, redirect: 'manual'});
  }
  return {
    origin, request,
    json(method, target, value, init) {
      const headers = new Headers(init?.headers);
      headers.set('Content-Type', 'application/json');
      return request(target, {...init, method, headers, body: JSON.stringify(value)});
    },
    form(target, fields, init) {
      const headers = new Headers(init?.headers);
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
      return request(target, {...init, method: 'POST', headers, body: new URLSearchParams(fields)});
    },
  };
}
