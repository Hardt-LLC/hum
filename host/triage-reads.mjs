import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Data only: projects may supply a month or another route parameter, never
// a request URL, credential, expected status or replacement team/issue ID.
export function readSamples(pkg) {
  const file = join(pkg, 'preview.json');
  const stat = lstatSync(file, {throwIfNoEntry:false});
  if (!stat) return {};
  if (!stat.isFile() || stat.size > 65536) throw new Error('Expected a small regular preview.json file.');
  const samples = JSON.parse(readFileSync(file, 'utf8'));
  if (!samples || typeof samples !== 'object' || Array.isArray(samples)) throw new Error('Expected a preview sample map.');
  return samples;
}

export function workspaceReadPath(pattern, team, issue, fields = {}) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  const parts = pattern.split('/');
  if (!parts.includes(':team')) return null;
  let used = 0;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part === ':team') parts[i] = String(team);
    else if (part === ':issue') parts[i] = String(issue);
    else if (part.startsWith(':')) {
      const key = part.slice(1);
      if (!Object.hasOwn(fields, key)) return null;
      const value = fields[key];
      if (typeof value !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/.test(value)) return null;
      parts[i] = value;
      used++;
    } else parts[i] = encodeURIComponent(part);
  }
  return used === Object.keys(fields).length ? parts.join('/') : null;
}
