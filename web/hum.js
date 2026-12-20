const mounted = new WeakMap();
const key = node => node?.getAttribute?.('data-hum-key') ?? null;
const uint32 = s => typeof s === 'string' && /^(0|[1-9]\d{0,9})$/.test(s) && +s <= 0xffffffff;
const toggle = el => el.type === 'checkbox' || el.type === 'radio';
const control = el => el.matches('input, textarea, select');

function compatible(a, b) {
  return a && a.nodeName === b.nodeName && a.namespaceURI === b.namespaceURI &&
    (!a.matches?.('input, textarea, select, button') || (a.type === b.type && a.name === b.name));
}

function move(parent, node, before, active) {
  if (parent.moveBefore) parent.moveBefore(node, before);
  else if (node.contains(active)) {
    // Don't detach the focused subtree, even on browsers without atomic moves.
    const after = node.nextSibling;
    while (before !== node) {
      const next = before.nextSibling;
      parent.insertBefore(before, after);
      before = next;
    }
  } else parent.insertBefore(node, before);
}

function children(parent, frame, ctx) {
  let cursor = parent.firstChild, keyed, plain, position = 0;
  for (const fresh of frame.childNodes) {
    const id = key(fresh);
    // Common case: identical sibling order, no index needed. On divergence,
    // match keyed siblings by identity and unkeyed siblings by unkeyed ordinal.
    if (!keyed && cursor && (id !== key(cursor) || !compatible(cursor, fresh))) {
      keyed = new Map();
      plain = [];
      for (let n = cursor; n; n = n.nextSibling) {
        const k = key(n);
        if (k === null) plain.push(n); else keyed.set(k, n);
      }
    }
    const old = keyed ? (id === null ? plain[position++] : keyed.get(id)) : cursor;
    if (compatible(old, fresh)) {
      if (old !== cursor) move(parent, old, cursor, ctx.active);
      patch(old, fresh, ctx);
      cursor = old.nextSibling;
    } else parent.insertBefore(parent.ownerDocument.importNode(fresh, true), cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

function state(el) {
  if (el.localName === 'select') return Array.from(el.selectedOptions);
  return toggle(el) ? el.checked : el.value;
}

function sameState(a, b) {
  return Array.isArray(a) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
}

function patch(el, fresh, ctx) {
  if (el.nodeType !== 1) {
    if (el.data !== fresh.data) el.data = fresh.data;
    return;
  }
  // A matching event is not a successful validation. Keep the entire draft
  // if the response marks the submitted form or one of its controls invalid.
  if (el === ctx.form && ctx.reset) {
    // A named form field can shadow a DOM method on HTMLFormElement.
    const invalid = '[aria-invalid="true"]';
    ctx.invalid = Element.prototype.matches.call(fresh, invalid) || !!Element.prototype.querySelector.call(fresh, invalid);
  }
  const field = control(el) && el.type !== 'file';
  const snapshot = ctx.reset;
  const submitted = field && snapshot?.has(el) && el.form === ctx.form;
  const before = field && state(el);
  const newer = field && (ctx.edits.get(el) > ctx.at || ctx.composing.has(el));
  const reset = submitted && !ctx.invalid && !newer && sameState(snapshot.get(el), before);
  const keep = field && !reset && (el === ctx.active || newer || submitted);
  const select = el.localName === 'select';
  const changed = field && (select ? el.options.length !== fresh.options.length ||
    Array.prototype.some.call(el.options, (opt, i) => opt.defaultSelected !== fresh.options[i].defaultSelected) :
    toggle(el) ? el.defaultChecked !== fresh.defaultChecked : el.defaultValue !== fresh.defaultValue);
  // A pristine input follows its value attribute; pin the live value first so
  // a change to its default doesn't move the caret. Never touch an IME buffer
  // or a partial number that the browser cannot yet represent as a string.
  const deferValue = keep && (ctx.composing.has(el) || el.validity.badInput);
  if (keep && changed && !select && !toggle(el) && !deferValue) el.value = el.value;
  // Keep the browser's disclosure and modal state until the node is replaced.
  const localAttr = el.localName === 'details' || el.localName === 'dialog' ? 'open' : deferValue ? 'value' : null;
  for (let i = el.attributes.length - 1; i >= 0; i--) {
    const name = el.attributes[i].name;
    if (name !== localAttr && !fresh.hasAttribute(name)) el.removeAttribute(name);
  }
  for (const {name, value} of fresh.attributes) {
    if (name !== localAttr && el.getAttribute(name) !== value) el.setAttribute(name, value);
  }
  if (!(deferValue && el.localName === 'textarea')) children(el, fresh, ctx);
  if (!field || deferValue) return;
  if (select) {
    // Option nodes are themselves reconciled. Preserve surviving selections
    // while typing; otherwise let native option defaults and browser state work.
    if (reset || changed || keep) {
      const selectedNodes = keep ? new Set(before.filter(opt => el.contains(opt))) : null;
      if (keep && before.length && !selectedNodes.size) return;
      for (let i = 0; i < el.options.length; i++) {
        const selected = keep ? selectedNodes.has(el.options[i]) : fresh.options[i].selected;
        if (el.options[i].selected !== selected) el.options[i].selected = selected;
      }
    }
  } else if (keep || reset || changed) {
    const prop = toggle(el) ? 'checked' : 'value';
    const value = keep ? before : fresh[prop];
    if (el[prop] !== value) el[prop] = value;
  }
}

function resetSnapshot(form) {
  if (!form.hasAttribute('data-hum-reset')) return null;
  const result = new Map();
  for (const el of form.elements) {
    if (el.name && control(el) && !el.matches(':disabled, [type=file], [type=submit], [type=button], [type=image], [type=reset]')) {
      result.set(el, state(el));
    }
  }
  return result;
}

export function mount(root, local) {
  if (mounted.has(root)) return mounted.get(root);
  const doc = root.ownerDocument, error = doc.getElementById('hum-error');
  const life = new AbortController(), {signal} = life;
  const edits = new WeakMap(), composing = new WeakMap(), committed = new WeakMap();
  const queue = [];
  const session = local ? null : {'X-Hum-Session': root.dataset.humSession};
  let clock = 0, busy = false, expired = false;
  let confirmedHash = '', navigation = null;

  function report(message) {
    if (!error) return;
    const reload = doc.createElement('button');
    reload.type = 'button';
    reload.textContent = 'Reload';
    reload.addEventListener('click', () => doc.location.reload(), {signal});
    error.replaceChildren(message + ' ', reload);
    error.hidden = false;
  }

  async function drain() {
    if (busy || signal.aborted) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    try {
      while (queue.length && !signal.aborted) {
        const {target: source, kind, fields, reset, at, hash} = queue.shift();
        // A previous response may have replaced the router or moved its slot.
        const target = kind === 'navigate' ? root.querySelector('[data-hum-navigate]') : source;
        if (!target?.isConnected || !root.contains(target) || target.matches(':disabled')) continue;
        const binding = target.getAttribute(`data-hum-${kind}`);
        if (!uint32(binding)) continue;
        const slot = Number(binding), revision = root.dataset.humRevision;
        const event = {revision, slot, kind, fields};
        const body = local && !fields.length ? '' : JSON.stringify(event);
        if (fields.length > 64 || (body.length > 21845 && new TextEncoder().encode(body).length > 65536)) {
          report('Too much data to send. Shorten the text or submit fewer fields.');
          continue;
        }
        let frame, stale;
        if (local) {
          frame = await local(event);
          if (frame.status === 'invalid') {
            report('A field contains invalid text. Remove null or malformed characters and try again.');
            continue;
          }
          stale = frame.status === 'stale';
        } else {
          const res = await fetch('/_hum', {
            method: 'POST', signal, redirect: 'error',
            headers: {'Content-Type': 'application/json', ...session}, body,
          });
          if (signal.aborted) return;
          if (res.status === 429 || res.status === 503) {
            queue.length = 0;
            const retry = res.headers.get('Retry-After');
            report(retry ? `Too many requests. Try again in ${retry} ${retry === '1' ? 'second' : 'seconds'}.` :
              'The server is busy. Try again in a moment.');
            return;
          }
          if (res.status === 410) expired = true;
          if (res.status !== 200 && res.status !== 409) throw new Error(`HTTP ${res.status}`);
          stale = res.status === 409;
          frame = await res.json();
        }
        if (signal.aborted) return;
        if (!uint32(frame.revision) || typeof frame.html !== 'string') throw new Error('invalid worker response');
        if (stale) queue.length = 0;
        const template = doc.createElement('template');
        template.innerHTML = frame.html;
        const ctx = {active: doc.activeElement, edits, composing, at, form: target, reset: stale ? null : reset};
        // A checked radio in a different subtree can be unchecked as a side
        // effect of patching its peer. Remember protected selections up front.
        const radios = root.querySelectorAll('input[type=radio]:checked');
        children(root, template.content, ctx);
        for (const el of radios) {
          if (!el.checked && root.contains(el) && (edits.get(el) > at ||
              (ctx.reset?.has(el) ? ctx.invalid || !ctx.reset.get(el) : el === ctx.active))) el.checked = true;
        }
        root.dataset.humRevision = frame.revision;
        if (kind === 'navigate' && !stale) confirmedHash = hash;
        if (stale) report('The page changed before your action arrived. Review the updated page and try again.');
        else if (error) error.hidden = true;
        root.dispatchEvent(new CustomEvent('hum:render', {detail: {revision: frame.revision, kind, slot}}));
      }
    } catch (err) {
      queue.length = 0;
      if (!signal.aborted) report(expired ? 'This session has expired.' : `Could not confirm whether the action succeeded (${err.message}).`);
      if (local) expired = true; // A failed worker has already been terminated.
    } finally {
      busy = false;
      if (!signal.aborted) root.removeAttribute('aria-busy');
      if (navigation && !expired) {
        const {hash, link} = navigation;
        navigation = null;
        root.inert = false;
        // A rate limit, stale frame or earlier failed action can discard a
        // queued navigation. Restore the visible URL without replaying anything.
        if (hash !== confirmedHash && doc.location.hash === hash) {
          const {history} = doc.defaultView;
          history.replaceState(history.state, '', doc.location.href.split('#', 1)[0] + confirmedHash);
        }
        if (link?.isConnected && doc.activeElement === doc.body) link.focus({preventScroll: true});
      }
    }
  }

  function enqueue(target, kind, fields, reset = null) {
    // Modal dialogs can escape an inert ancestor. Never rebind an action
    // from the outgoing page to a control on the incoming page.
    if (expired || (navigation && kind !== 'navigate') || !target.hasAttribute(`data-hum-${kind}`)) return;
    const last = queue.at(-1);
    const entry = {target, kind, fields, reset, at: clock, hash: navigation?.hash};
    if (last?.kind === kind && (kind === 'navigate' || (kind === 'input' && last.target === target))) queue[queue.length - 1] = entry;
    else queue.push(entry);
    void drain();
  }

  function input(target, kind) {
    const fields = [['value', target.value]];
    if (toggle(target)) fields.push(['checked', String(target.checked)]);
    enqueue(target, kind, fields);
  }

  function handle(event) {
    const target = event.target, kind = event.type;
    if (kind === 'click') {
      const bound = target.closest?.('[data-hum-click]');
      if (!bound || !root.contains(bound) || event.defaultPrevented) return;
      const interactive = target.closest('a[href], button, input, select, textarea, label, [contenteditable=true]');
      if (interactive && interactive !== bound && bound.contains(interactive)) return;
      event.preventDefault();
      enqueue(bound, kind, []);
    } else if (kind === 'submit') {
      if (!target.matches('form[data-hum-submit]') || event.defaultPrevented) return;
      event.preventDefault();
      const fields = [];
      for (const pair of new FormData(target, event.submitter ?? null)) {
        if (typeof pair[1] === 'string') fields.push(pair);
      }
      enqueue(target, kind, fields, resetSnapshot(target));
    } else if (target.matches && control(target)) {
      edits.set(target, ++clock); // Includes unbound fields in a submitted form.
      if (kind === 'compositionstart') {
        composing.set(target, target.value);
        committed.delete(target);
      } else if (kind === 'compositionend') {
        const start = composing.get(target);
        composing.delete(target);
        if (start !== undefined && start !== target.value) {
          const commit = {value: target.value};
          committed.set(target, commit);
          setTimeout(() => { if (committed.get(target) === commit) committed.delete(target); }, 0);
          input(target, 'input');
        }
      } else if (!composing.has(target) && !event.isComposing) {
        // Engines differ on whether the final input precedes or follows IME end.
        const duplicate = kind === 'input' && committed.get(target)?.value === target.value;
        committed.delete(target);
        if (!duplicate) input(target, kind);
      }
    }
  }

  // Let the browser own history, modified clicks and copying links. Never
  // forward document queries, conventional anchors or unrelated fragments.
  function navigate() {
    const hash = doc.location.hash;
    if (expired || hash === (navigation?.hash ?? confirmedHash)) return;
    // Location.hash is empty for both the bare address and href="#".
    if (hash ? !hash.startsWith('#/') : doc.location.href.endsWith('#')) return;
    const target = root.querySelector('[data-hum-navigate]');
    if (!target) return;
    navigation = {hash, link: navigation?.link ?? doc.activeElement?.closest('a[href]')};
    root.inert = true;
    enqueue(target, 'navigate', [['url', hash.slice(1) || '/']]);
  }

  for (const kind of ['click', 'input', 'change', 'submit', 'compositionstart', 'compositionend']) {
    root.addEventListener(kind, handle, {signal});
  }
  if (root.querySelector('[data-hum-navigate]')) {
    doc.defaultView.addEventListener('hashchange', navigate, {signal});
    navigate();
  }
  // A page restored from the back/forward cache still owns its session.
  // Navigation may cancel this best-effort request; the server also expires idle workers.
  if (!local) doc.defaultView.addEventListener('pagehide', event => {
    if (event.persisted || expired) return;
    void fetch('/_hum/close', {
      method: 'POST', headers: session, keepalive: true, redirect: 'error',
    }).catch(() => { /* There is no document left to notify. */ });
  }, {signal});
  function unmount() {
    if (signal.aborted) return;
    life.abort();
    queue.length = 0;
    if (navigation) root.inert = false;
    navigation = null;
    root.removeAttribute('aria-busy');
    mounted.delete(root);
  }
  mounted.set(root, unmount);
  return unmount;
}

const root = document.getElementById('hum-root');
if (root?.hasAttribute('data-hum-session')) mount(root);
