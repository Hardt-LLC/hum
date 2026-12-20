import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

// A stderr filter, not a second compiler. Forward bytes immediately (including
// progress reports without newlines); append advice separately. ./hum retains
// the actual build exit code, even for failures this filter does not recognize.
const pkg = process.argv[2];
const hints = new Set();
const rules = [
  [/\bborrow(?:ed|ing)?\b|doesn't live long enough/, 'Follow the compiler’s borrow and use locations. End the borrow before reusing or mutating the value.'],
  [/nothing named .+ is in scope|unresolved import/, 'Check the spelling, the `use` declaration and the package’s BUILD.bazel deps.'],
  [/proofs\/ doesn't answer|its tactic doesn't prove|goal .+ is false|default_tactic|precondition|postcondition/, 'Check the named goal against the function contract and its callers. Supply the missing guard, invariant or proof rather than disabling the check.'],
  [/expected `|brace is never closed|delimiter/, 'Inspect the marked token and its preceding declaration for a missing separator or unmatched delimiter.'],
];
function add(message) {
  if (hints.size < 5) hints.add(message);
}

const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
process.stdin.pipe(process.stdout, {end: false});
let pending;
for await (const raw of lines) {
  const line = stripVTControlCharacters(raw);
  if (pending) {
    const source = /^\s*--> (.+\.(?:rt|rs|antt)):(\d+):(\d+)$/.exec(line);
    if (source) {
      // Bazel runs in /workspace or a sandbox execroot; point back to the
      // editable source, not a host path inferred from matching basenames.
      const path = source[1].replace(/^\/workspace\/|^\/.*\/execroot\/(?:_main|hum)\//, '');
      add(`${path}:${source[2]}:${source[3]}: ${pending}`);
      pending = undefined;
      continue;
    }
    add(pending);
    pending = undefined;
  }
  if (line.startsWith('error: ')) {
    pending = rules.find(([pattern]) => pattern.test(line))?.[1];
  } else if (line.startsWith('ERROR: ')) {
    const target = /no such target '([^']+)'/.exec(line)?.[1];
    if (target === `//${pkg}:${basename(pkg)}`) {
      add(`In ${pkg}/BUILD.bazel, declare a rattle_binary named "${basename(pkg)}" or select a different package.`);
    } else if (target) {
      add(`Check the BUILD.bazel deps using ${target}; the dependency label must name a declared target.`);
    } else if (line.includes('no such package')) {
      add('Check the package path in the failing label. A Bazel package is a directory containing BUILD or BUILD.bazel.');
    }
  } else if (/^Cannot connect to the Docker daemon|^docker: .*connect to the Docker daemon/i.test(line)) {
    add('Start Docker or select a reachable Docker context, then run ./hum doctor.');
  }
}
if (pending) add(pending);
for (const hint of hints) console.error(`Hum hint: ${hint}`);
