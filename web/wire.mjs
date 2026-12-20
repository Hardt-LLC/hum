// The HTTP host and the browser worker speak the same line protocol to Rattle.
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const kinds = new Set(['click', 'input', 'change', 'submit', 'navigate']);
export const frameLimit = 2 * 1024 * 1024;
const isRevision = s => typeof s === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(s) && Number(s) <= 0xffffffff;
// Unicode mode treats a valid surrogate pair as one non-surrogate code point.
const isField = s => typeof s === 'string' && !/[\0\uD800-\uDFFF]/u.test(s);
const field = s => s.replaceAll('%', '%25').replaceAll('\t', '%09').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

export function encodeEvent(data) {
  const {revision, slot, kind, fields} = data ?? {};
  if (!isRevision(revision) || !Number.isInteger(slot) || slot < 0 || slot > 0xffffffff || !kinds.has(kind) ||
      !Array.isArray(fields) || fields.length > 64) return null;
  const parts = [revision, slot, kind];
  for (const pair of fields) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isField)) return null;
    parts.push(field(pair[0]), field(pair[1]));
  }
  return parts.join('\t') + '\n';
}

export function decodeFrame(bytes) {
  const line = utf8.decode(bytes);
  const match = /^(ok|stale)\t([0-9]{1,10})\t/.exec(line);
  if (!match || !isRevision(match[2])) throw new Error('Invalid worker frame header.');
  const html = line.slice(match[0].length);
  if (/[\0\t\r\n]/.test(html)) throw new Error('Invalid worker fragment.');
  return {status: match[1], revision: match[2], html};
}
