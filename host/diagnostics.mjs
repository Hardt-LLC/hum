import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

// Match the Rattle compiler's own headers, not words in source excerpts. Never
// open a reported path. Only validated filenames, coordinates and fixed advice enter hints.
const rules = [
  [/this value may have been moved|can't move from behind a reference/, 'Borrow the value if the callee only reads it, or move the consuming call after the last use.'],
  [/a value that can't be dropped/, 'Consume or return the linear value on every path, including early returns and reassignment.'],
  [/this `match` (?:doesn't cover|has no arm)/, 'Add a match arm for each missing case, including the values outside any guarded arm.'],
  [/this variable may not have been assigned/, 'Initialize the variable on every path that reaches the marked use.'],
  [/^error: (?:a borrowed value doesn't|a (?:lifetime|generic type) may not) live long enough$/, 'A reference must not outlive its source. Keep borrowed request fields inside the handler; return or store owned data if it needs to live longer.'],
  [/^error: this place (?:isn't mutable|can't be borrowed as mutable)$/, 'Check whether the binding or reference permits mutation. A read handler receives shared state; put state changes in a write handler.'],
  [/^error: (?:this is|a value is) .+ while it is (?:already |mutably )?borrowed$/, 'Follow the compiler’s borrow and use locations. End the borrow before reusing or mutating the value.'],
  [/nothing (?:named .+|with this name) is in scope|no macro named .+ is in scope|unresolved import/, 'Check the spelling, the `use` declaration and the package’s BUILD.bazel deps.'],
  [/^error: the codegen interfaces don't describe .+`const_eval = True`/, 'If a constant calls a constructor from another crate, set `const_eval = True` in the consuming crate’s BUILD.bazel rule. Otherwise check for stale dependency interfaces.'],
  [/^error: no file was read for this module\b/, 'Check the marked `mod` declaration against the name and location of its .rt file. Restore a missing app-owned module from source control.'],
  [/^error: `[^`]+` (?:has no method .+ in scope|doesn't have the method )/, 'Check the method name and the receiver type. If a trait supplies the method, import that trait in this module.'],
  [/^error: `[^`]+` has no visible field |^error: (?:a field here is private|some fields are missing:)/, 'Compare the field names and visibility with the struct declaration. For generated records, check the model declaration rather than editing the generated module.'],
  [/^error: (?:`[^`]+` is private|this is private)$/, 'Check visibility at the module boundary. A registration function called by its parent can use `pub(super)`.'],
  [/doesn't implement `(?:[^`]*::)?Bind(?:<[^`]*>)?`/, 'Check the handler input for this path, query or body. Derive `hum::ApiInput` on a supported named struct or implement `hum::Bind` for the input type.'],
  [/doesn't implement `(?:[^`]*::)?ApiValue`/, 'Use a result type with a JSON representation and schema. For a named response struct, derive `hum::ApiObject` and use supported field types.'],
  [/^error: `[^`]+` doesn't implement `/, 'Compare the required trait and its type arguments with the implementations in scope. Read any “since” clause for the underlying bound.'],
  [/proofs\/ doesn't answer|its tactic doesn't prove|goal .+ is false|default_tactic|precondition|postcondition/, 'Check the named goal against the function contract and its callers. Supply the missing guard, invariant or proof rather than disabling the check.'],
  [/^error: expected `.+`, found `.+`$/, 'Compare the marked expression’s type with the parameter or return type. Check ownership and reference levels before adding a conversion.'],
  [/^error: this needs a type annotation$/, 'Annotate the marked binding or the closure parameter so Rattle can determine the concrete type.'],
  [/^error: this call takes \d+ arguments?, but has \d+$/, 'Compare the call with the function declaration. Check the number and order of arguments, including any router state or request parameter.'],
  [/^error: expected |brace is never closed|this item has no `;` or braces at its end|delimiter/, 'Inspect the marked token and its preceding declaration for a missing separator or unmatched delimiter.'],
];

function sourceFile(value) {
  const local = value.replace(/^\/workspace\/|^\/.*\/execroot\/(?:_main|hum)\//, '').replace(/^\.\//, '');
  if (/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:rt|rs|antt)$/.test(local)) return local;
}

function location(value) {
  const parts = /^(.+)(:[1-9]\d*:[1-9]\d*)$/.exec(value);
  const file = parts && sourceFile(parts[1]);
  if (file) return file + parts[2];
}

// Forward the unmodified compiler stream, including progress without newlines.
// The launcher, not this filter, remains responsible for the build exit code.
export async function diagnose(input, output, pkg) {
  const hints = new Set();
  const add = message => { if (hints.size < 5) hints.add(message); };
  let pending;
  function finish() {
    if (pending?.message || pending?.at || pending?.call) {
      const {at, call, message, note} = pending;
      // Rattle reports the expansion first, then the chain of invocations from inside out.
      const where = call?.startsWith(pkg + '/') ? call : at ?? call;
      const other = call && at && call !== at ? (where === call ? ` Expansion: ${at}.` : ` Macro call: ${call}.`) : '';
      add((where ? `${where}: ` : '') + (message ?? 'Inspect the marked expression and the compiler notes above.') + other + (note ?? ''));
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
        if (at && note[1] === 'in the macro call') {
          if (!pending.call || at.startsWith(pkg + '/')) pending.call = at;
        } else if (at && !pending.note) pending.note = ` See ${at} (${note[1].replace(/^the | is$/g, '')}).`;
        continue;
      }
      if (/^\s*(?:\d+\s*)?\||^note: /.test(line)) continue;
      finish();
    }
    if (line.startsWith('error: ')) {
      pending = {message: rules.find(([pattern]) => pattern.test(line))?.[1]};
      // A loader failure has a filename in the header but no excerpt or line/column.
      const failed = /^error: can't read ([^:]+): /.exec(line);
      const file = failed && sourceFile(failed[1]);
      if (file?.startsWith(pkg + '/')) {
        pending.at = file;
        pending.message = 'Check the module filename and permissions; restore a missing source from version control.';
      }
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
