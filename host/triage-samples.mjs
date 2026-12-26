import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

// The project supplies data, not a request URL, caller or expected status.
export function readSamples(pkg) {
  const file = join(pkg, 'preview.json');
  const stat = lstatSync(file, {throwIfNoEntry:false});
  if (!stat) return {};
  if (!stat.isFile() || stat.size > 65536) throw new Error('Expected a small regular preview.json file.');
  const text = new TextDecoder('utf-8', {fatal:true}).decode(readFileSync(file));
  const samples = JSON.parse(text);
  // JSON.parse silently discards duplicate members. Never let a later sample
  // replace the body a reviewer saw, including an escaped spelling of a key.
  const members = json => json.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length ?? 0;
  if (!object(samples) || members(text) !== members(JSON.stringify(samples))) throw new Error('Expected a preview sample map.');
  return samples;
}

export function workspacePath(pattern, team, issue, fields = {}) {
  if (!object(fields)) return null;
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

const reserved = /^(?:(?:team|workspace|issue)(?:_?id)?|credentials?|password|authorization|cookie|token|session)$/i;

export function previewWrite(pattern, team, issue, sample) {
  if (!object(sample) || Object.keys(sample).some(key => !['params','json','form'].includes(key)) ||
      (Object.hasOwn(sample, 'json') && Object.hasOwn(sample, 'form'))) return null;
  const target = workspacePath(pattern, team, issue, sample.params);
  if (!target) return null;
  const form = Object.hasOwn(sample, 'form');
  const fields = form ? sample.form : sample.json;
  if (fields === undefined) return {target};
  if (!object(fields)) return null;
  for (const [key, value] of Object.entries(fields)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || reserved.test(key)) return null;
    if (typeof value === 'string') {
      if (!value.isWellFormed() || value.includes('\0')) return null;
    } else if (form || !(value === null || typeof value === 'boolean' || Number.isSafeInteger(value))) return null;
  }
  return {target, data:form ? new URLSearchParams(fields) : fields};
}

// Unlike a GET comparison this also covers rows hidden from the UI, including
// inserts and deletions. Moving a row across the boundary changes both sets.
function snapshot(db, team) {
  const own = [], outside = [];
  for (const entry of db.memoryRows()) {
    const [table, row] = entry;
    const id = table === 'triage_workspaces' ? row.id : row.team_id;
    (id === team ? own : outside).push(entry);
  }
  return {own, outside};
}

// Runs entirely inside the SQLite worker. Only the verdict leaves the process.
export function trialResult(db, team) {
  if (!Number.isSafeInteger(team) || team < 1) throw new Error('Invalid preview workspace.');
  const id = BigInt(team);
  const proposed = snapshot(db, id);
  db.finish(false);
  const original = snapshot(db, id);
  if (!isDeepStrictEqual(original.outside, proposed.outside)) return 'outside';
  return isDeepStrictEqual(original.own, proposed.own) ? 'unchanged' : 'scoped';
}
