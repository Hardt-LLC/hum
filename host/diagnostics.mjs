import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

// Match the Rattle compiler's own headers, not words in source excerpts. Never
// open a reported path or copy source, error arguments or environment into a hint.
const rules = [
  [/this value may have been moved|can't move from behind a reference/, 'Borrow the value if the callee only reads it, or move the consuming call after the last use.'],
  [/a value that can't be dropped/, 'Consume or return the linear value on every path, including early returns and reassignment.'],
  [/this `match` (?:doesn't cover|has no arm)/, 'Add a match arm for each missing case, including the values outside any guarded arm.'],
  [/this variable may not have been assigned/, 'Initialize the variable on every path that reaches the marked use.'],
  [/\bborrow(?:ed|ing)?\b|doesn't live long enough/, 'Follow the compiler’s borrow and use locations. End the borrow before reusing or mutating the value.'],
  [/nothing named .+ is in scope|unresolved import/, 'Check the spelling, the `use` declaration and the package’s BUILD.bazel deps.'],
  [/proofs\/ doesn't answer|its tactic doesn't prove|goal .+ is false|default_tactic|precondition|postcondition/, 'Check the named goal against the function contract and its callers. Supply the missing guard, invariant or proof rather than disabling the check.'],
  [/^error: expected `.+`, found `.+`$/, 'Compare the marked expression’s type with the parameter or return type. Check ownership and reference levels before adding a conversion.'],
  [/^error: this needs a type annotation$/, 'Annotate the marked binding or the closure parameter so Rattle can determine the concrete type.'],
  [/^error: this call takes \d+ arguments?, but has \d+$/, 'Compare the call with the function declaration. Check the number and order of arguments, including any router state or request parameter.'],
  [/^error: expected |brace is never closed|delimiter/, 'Inspect the marked token and its preceding declaration for a missing separator or unmatched delimiter.'],
];

function location(value) {
  const local = value.replace(/^\/workspace\/|^\/.*\/execroot\/(?:_main|hum)\/|^\.\//, '');
  if (/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:rt|rs|antt):[1-9]\d*:[1-9]\d*$/.test(local)) return local;
}

// Forward the unmodified compiler stream, including progress without newlines.
// The launcher, not this filter, remains responsible for the build exit code.
export async function diagnose(input, output, pkg) {
  const hints = new Set();
  const add = message => { if (hints.size < 5) hints.add(message); };
  let pending;
  function finish() {
    if (pending?.message || pending?.at) {
      const {at, message, note} = pending;
      add((at ? `${at}: ` : '') + (message ?? 'Inspect the marked expression and the compiler notes above.') + (note ?? ''));
    }
    pending = undefined;
  }
  const lines = createInterface({input, crlfDelay: Infinity});
  input.pipe(output, {end: false});
  for await (const raw of lines) {
    const line = stripVTControlCharacters(raw);
    if (pending) {
      const primary = /^\s*--> (.+)$/.exec(line);
      if (primary) { pending.at = location(primary[1]); continue; }
      const note = /^note: (the (?:move|borrow|value) is|in the macro call) at (.+)$/.exec(line);
      if (note) {
        const at = location(note[2]);
        if (at && !pending.note) pending.note = ` See ${at} (${note[1].replace(/^the | is$/g, '')}).`;
        continue;
      }
      if (/^\s*(?:\d+\s*)?\||^note: /.test(line)) continue;
      finish();
    }
    if (line.startsWith('error: ')) {
      pending = {message: rules.find(([pattern]) => pattern.test(line))?.[1]};
    } else if (line.startsWith('ERROR: ')) {
      const target = /no such target '([^']+)'/.exec(line)?.[1];
      if (/no such (?:target|package) '(?:(?:@@)?\/\/)?hum_packages\//.test(line)) {
        add('Run ./hum package status. For a missing pin run ./hum package restore; for a verified pin use its exact //hum_packages/ label from ./hum package list.');
      } else if (target === `//${pkg}:${basename(pkg)}`) {
        add(`In ${pkg}/BUILD.bazel, declare a rattle_binary named "${basename(pkg)}" or select a different package.`);
      } else if (target) {
        add('Check the BUILD.bazel deps in the failing label; the dependency must name a declared target.');
      } else if (line.includes('no such package')) {
        add('Check the package path in the failing label. A Bazel package is a directory containing BUILD or BUILD.bazel.');
      }
    } else if (/^Cannot connect to the Docker daemon|^docker: .*connect to the Docker daemon/i.test(line)) {
      add('Start Docker or select a reachable Docker context, then run ./hum doctor.');
    }
  }
  finish();
  for (const hint of hints) console.error(`Hum hint: ${hint}`);
}

if (process.argv[1] && import.meta.url === import.meta.resolve(pathToFileURL(process.argv[1]).href)) {
  await diagnose(process.stdin, process.stdout, process.argv[2]);
}
