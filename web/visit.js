// Opt-in enhancement for hosted Hum pages. History holds region names, never HTML or form data.
const namePattern = /^[A-Za-z0-9_-]+$/;
const accountPath = /\/(?:_hum|accounts?|auth|session|log[-_]?out|sign[-_]?out|log[-_]?in|sign[-_]?in)(?:\/|$)/i;
const privateName = /password|passwd|passphrase|credential|secret|token|csrf|otp|^(?:pass|pin|key|authorization|session(?:[_-]?id)?)$|(?:api|access|private)[_-]?key|log[-_]?out|sign[-_]?out/i;
const logout = /^(?:log[-_]?out|sign[-_]?out)$/i;
const intentName = /^(?:action|intent|op|operation)$/i;
const accountAction = (key, value) => intentName.test(key) && logout.test(value);
// A document rendered by a native POST has no safe GET history entry.
const actor = document.querySelector('#hum-root[data-hum-get]')?.dataset.humActor;
const status = document.createElement('p');
status.setAttribute('role', 'status');
status.setAttribute('aria-live', 'polite');
status.dataset.humVisitStatus = '';

const localHTTP = url => (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === location.origin && !url.username && !url.password;
function httpURL(value, base = document.baseURI) {
  let url;
  try { url = new URL(value, base); } catch { return null; }
  return localHTTP(url) ? url : null;
}

function publicURL(url) {
  if (!url || url.href.includes('#')) return false;
  try { if (accountPath.test(decodeURIComponent(url.pathname))) return false; } catch { return false; }
  for (const [key, value] of url.searchParams) if (privateName.test(key) || accountAction(key, value)) return false;
  return true;
}

function region(doc, name) {
  if (!actor || typeof name !== 'string' || !namePattern.test(name)) return null;
  const root = doc.getElementById('hum-root');
  if (!root || root.hasAttribute('data-hum-session')) return null;
  const matches = root.querySelectorAll(`[data-hum-region="${name}"]`);
  return matches.length === 1 ? matches[0] : null;
}

// Adopt passive Hum markup only. Never import scripts, embedded documents, custom elements,
// event handlers or executable URLs from a fetched document into the active page.
const tags = new Set('main section article aside header footer nav div span h1 h2 h3 h4 p em strong small a code pre kbd time ul ol li dl dt dd form label input textarea select option button output fieldset legend details summary progress img dialog br table thead tbody tr th td'.split(' '));
const attrs = new Set('id class title role lang for form type name value placeholder maxlength min max step rows autocomplete disabled readonly checked selected multiple required hidden inert open tabindex width height download closedby accept method enctype alt target rel referrerpolicy ping accept-charset novalidate formmethod formenctype formtarget formnovalidate'.split(' '));
const element = Element.prototype;
const attr = (node, key) => node ? element.getAttribute.call(node, key) : null;
// Remember the server default, not a copy of the user's content. A panel left
// untouched follows the next server default, including on its first live read.
const disclosureSelector = 'details[data-hum-disclosure]';
const disclosureDefaults = new WeakMap();
function rememberDisclosure(panel, page) {
  disclosureDefaults.set(panel, {page, open:panel.open});
}

function prepare(root, base) {
  const walk = root.ownerDocument.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  for (let node; (node = walk.nextNode());) {
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !tags.has(node.localName) || attr(node, 'is') !== null) {
      if (node === root) return false;
      element.remove.call(node);
      continue;
    }
    for (const key of element.getAttributeNames.call(node)) {
      if (key === 'action' || key === 'formaction' || key === 'href' || key === 'src') {
        const value = attr(node, key);
        // Validation can render at a POST-only URL. Its field links belong to this document.
        if (key === 'href' && value.trimStart().startsWith('#')) continue;
        let url;
        try { url = new URL(value, base); } catch { /* Remove an invalid target. */ }
        if (url && (localHTTP(url) || (key === 'href' && url.protocol === 'https:' && !url.username && !url.password))) {
          element.setAttribute.call(node, key, url.href);
          continue;
        }
        if (key === 'action' || key === 'formaction') return false; // Never retarget a write.
      } else if (attrs.has(key) || key.startsWith('aria-') || key.startsWith('data-hum-')) continue;
      element.removeAttribute.call(node, key);
    }
    if (node.localName === 'details' && disclosureKey(node)) rememberDisclosure(node, base);
  }
  return true;
}

const htmlResponse = response => response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/html' &&
  !/^attachment\b/i.test(response.headers.get('content-disposition') || '');
const samePageActor = doc => doc.getElementById('hum-root')?.dataset.humActor === actor && !doc.querySelector('input[type="password" i]');
function markedURL(value) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\x00-\x20\x7f]/.test(value)) return null;
  const url = httpURL(value, location.origin);
  return publicURL(url) ? url : null;
}

let scope = history.state?.humVisit;
let shown = location.href;
let sequence = 0, generation = 0, reading, writing, queued;
function remember(name, url, traversing) {
  const next = scope?.name === name ? scope : {name, group: `${performance.timeOrigin}:${++sequence}`};
  // Tag the initial entry too, so the first Back is a real, fresh GET. A switch
  // between independent regions starts a new group; crossing it restores the full page.
  if (!history.state?.humVisit && !traversing) history.replaceState({...history.state, humVisit: next}, '');
  const state = {...history.state, humVisit: next};
  if (traversing || location.href === url) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
  scope = next;
  shown = location.href;
}

function start(request) {
  const {name, url, body, after, trigger, traversing = false} = request;
  // Only a newer read may supersede a read. Don't invalidate an outstanding
  // POST: consume its response before running the last requested filter.
  if (writing) {
    if (!body) queued = request;
    return;
  }
  const id = ++generation;
  cancelRefresh();
  reading?.abort();
  if (!status.isConnected) document.body.append(status);
  status.textContent = body ? 'Submitting. Other submissions are paused.' : '';
  const controller = body ? null : new AbortController();
  reading = controller;
  if (body) {
    writing = [];
    // Include externally associated controls; never enable an app-disabled button.
    for (const button of document.querySelectorAll('button:enabled, input[type="submit"]:enabled')) {
      if (button.type !== 'submit' || !attr(button.form, 'data-hum-visit') ||
          (attr(button, 'formmethod') ?? attr(button.form, 'method'))?.toLowerCase() !== 'post') continue;
      button.disabled = true;
      writing.push(button);
    }
  }
  async function run() {
    let destination;
    try {
      let response = await fetch(url, {method: body ? 'POST' : 'GET', body, mode: 'same-origin',
        credentials: 'same-origin', headers: body ? {Accept: 'text/html', 'X-Hum-Visit': actor} : {Accept: 'text/html'},
        cache: 'no-store', signal: controller?.signal, redirect: after ? 'error' : 'follow'});
      if (id !== generation) return;
      const published = after && response.status === 204;
      if (published) {
        destination = after; // Confirmed write. Even a failed read may only fall back to this GET.
        response = await fetch(after, {mode:'same-origin', credentials:'same-origin', headers:{Accept:'text/html'}, cache:'no-store'});
        if (id !== generation) return;
      }
      destination = httpURL(response.url);
      const validation = response.status >= 400 && response.status < 500 && ![401, 403].includes(response.status);
      if (!publicURL(destination) || (!response.ok && !validation) ||
          !htmlResponse(response)) {
        if (body && !published && !response.redirected) destination = [401, 403].includes(response.status) || response.headers.get('X-Hum-Visit') === 'reload'
          ? httpURL(location.href) : null;
        throw Error('Not a visit page');
      }
      const finalURL = destination.href;
      if (body && !published && !response.redirected) destination = null; // POST-only URLs are not bookmarks or GET fallbacks.
      const html = await response.text();
      if (id !== generation) return;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const old = region(document, name), next = region(doc, name);
      if (!samePageActor(doc)) {
        destination ??= httpURL(location.href);
        throw Error('Page identity changed');
      }
      if (!old || !next || !prepare(next, finalURL)) throw Error('Missing region');
      const focus = document.activeElement;
      const moveFocus = focus === document.body || old.contains(focus) || focus === trigger || focus?.form === trigger;
      if (!queued?.traversing) remember(name, traversing && !response.redirected ? location.href : destination?.href ?? location.href, traversing);
      // A narrower foreground visit (a filter inside a rejected form region)
      // has not accepted or replaced that form. Keep protecting its server errors.
      for (const failed of rejected) {
        const previous = region(document, failed);
        if (!previous || element.contains.call(old, previous)) rejected.delete(failed);
      }
      if (validation) rejected.add(name);
      old.replaceWith(next);
      document.title = doc.title;
      if (moveFocus) {
        const target = validation && next.querySelector('[aria-invalid="true"]') || next;
        if (target === next && !target.hasAttribute('tabindex')) target.tabIndex = -1;
        target.focus();
      }
      status.textContent = validation ? 'Check the highlighted fields.' : `${next.getAttribute('aria-label') || doc.title || 'Page'} updated.`;
      return !validation;
    } catch {
      if (id !== generation) return;
      if (!body || destination) {
        // A document navigation is always GET, including after a POST/Redirect/GET.
        if (destination?.href === location.href || (traversing && (!destination || destination.href === url.href))) location.reload();
        else if (traversing) location.replace(destination.href);
        else location.assign(destination?.href ?? url.href);
      } else {
        status.textContent = 'Could not confirm this submission. Check the page before submitting again. ';
        const link = document.createElement('a');
        link.href = location.href;
        link.textContent = 'Check current page';
        // Following a link to the current fragment alone would not contact the server.
        link.addEventListener('click', event => {
          if (!plainClick(event)) return;
          event.preventDefault();
          location.reload();
        });
        status.append(link);
        link.focus();
      }
    }
  }
  const result = run();
  result.then(accepted => {
    if (id === generation) livePaused = accepted === undefined; // Uncertain outcomes pause all reads; validation protects its own region.
    if (!body) {
      if (reading === controller) reading = null;
      syncStreams();
      return;
    }
    for (const button of writing) button.disabled = false;
    const next = queued;
    queued = writing = null;
    // A filter must not hide a rejected draft or a lost-response warning.
    if (!next || id !== generation) { syncStreams(); return; }
    if (accepted) {
      if (next.traversing) restore(next.entry);
      else start(next);
    } else if (next.traversing) history.pushState({humVisit: scope}, '', shown);
  });
}

const targetOK = value => !value || value.toLowerCase() === '_self';
const plainClick = event => !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
document.addEventListener('click', event => {
  if (!plainClick(event)) return;
  const link = event.target.closest?.('a[href][data-hum-visit]');
  if (!link || link.hasAttribute('download') || link.hasAttribute('ping') || link.hasAttribute('referrerpolicy') ||
      /\b(?:external|noreferrer)\b/i.test(link.rel) || !targetOK(link.target || document.querySelector('base[target]')?.target)) return;
  const url = httpURL(link.href), name = link.dataset.humVisit;
  if (!publicURL(url) || !region(document, name)) return;
  event.preventDefault();
  start({name, url, trigger: link});
});

// Form controls can be associated by ID, outside the form subtree, and may be named 'action' or 'method'.
document.addEventListener('submit', event => {
  const form = event.target, submitter = event.submitter;
  if (event.defaultPrevented || !(form instanceof HTMLFormElement)) return;
  const name = attr(form, 'data-hum-visit');
  if (!region(document, name)) return;
  const method = (attr(submitter, 'formmethod') ?? attr(form, 'method') ?? 'get').toLowerCase();
  const enctype = (attr(submitter, 'formenctype') ?? attr(form, 'enctype') ?? 'application/x-www-form-urlencoded').toLowerCase();
  const target = attr(submitter, 'formtarget') ?? attr(form, 'target') ?? document.querySelector('base[target]')?.target;
  const action = attr(submitter, 'formaction') ?? attr(form, 'action');
  const url = httpURL(action || location.href);
  if (!['get', 'post'].includes(method) || enctype !== 'application/x-www-form-urlencoded' || !targetOK(target) ||
      !publicURL(url) || submitter?.type === 'image' || logout.test(submitter?.value) || /\b(?:external|noreferrer)\b/i.test(attr(form, 'rel')) ||
      !/^(?:utf-8)?$/i.test(attr(form, 'accept-charset') || '')) return;
  const controls = Reflect.get(HTMLFormElement.prototype, 'elements', form);
  for (const control of controls) {
    if (['file', 'password'].includes(control.type) || privateName.test(control.name) ||
        (control.type === 'hidden' && accountAction(control.name, control.value)) ||
        /password|one-time-code|cc-/i.test(control.autocomplete)) return;
  }
  const fields = new URLSearchParams();
  for (const [key, value] of new FormData(form, submitter)) {
    if (typeof value !== 'string' || privateName.test(key)) return;
    fields.append(key.replace(/\r\n|[\r\n]/g, '\r\n'), value.replace(/\r\n|[\r\n]/g, '\r\n'));
  }
  // Browser submitter overrides always keep their native destination. A publisher
  // is an explicit alternative, never a retry of the original form action.
  const publishing = method === 'post' && attr(submitter, 'formaction') === null && attr(submitter, 'formmethod') === null &&
    attr(form, 'data-hum-publish') !== null;
  const publish = publishing && markedURL(attr(form, 'data-hum-publish'));
  const after = publishing && markedURL(attr(form, 'data-hum-after'));
  if (publishing && (!publish || !after)) return;
  event.preventDefault();
  if (method === 'get') url.search = fields.toString();
  start({name, url:publish || url, after, body: method === 'post' ? fields : undefined, trigger: submitter || form});
});

function restore(entry) {
  const url = httpURL(location.href);
  // A native hash entry can also be reached from a different partial page. Restore its
  // content by GET first; never fetch or put a fragment into the request target.
  url.hash = '';
  if (entry && entry.group === scope?.group && publicURL(url) && region(document, entry.name)) {
    start({name: entry.name, url, traversing: true});
  } else {
    cancelRead();
    location.reload();
  }
}

function cancelRead() {
  ++generation;
  reading?.abort();
  reading = null;
  cancelRefresh();
}

function fragmentChanged() {
  if (shown === location.href || shown.split('#')[0] !== location.href.split('#')[0]) return false;
  shown = location.href;
  if (writing) queued = null;
  else cancelRead();
  return true;
}

addEventListener('popstate', event => {
  if (!actor || fragmentChanged()) return;
  const entry = event.state?.humVisit;
  if (!scope && !entry) return;
  if (writing) queued = {traversing:true, entry};
  else restore(entry);
});
addEventListener('hashchange', () => { fragmentChanged(); syncStreams(); });

// A stream is only an invalidation signal. Never use its data as markup, a
// selector, an identity, or a URL. All reads use the current visible bookmark.
const streams = new Map(), pending = new Set(), rejected = new Set();
// Weak flags only; never cache field values, HTML or selections between reads.
const edited = new WeakSet(), touched = new WeakSet();
const controlsSelector = 'input,textarea,select,[contenteditable]';
const liveSelector = '[data-hum-events][data-hum-region]';
const composing = new WeakSet();
let refresh, livePaused = false, away = false, interruptedWrite = false;
function cancelRefresh() {
  if (!refresh) return;
  for (const name of refresh.targets.keys()) pending.add(name);
  refresh.controller.abort();
  refresh = null;
}
function disconnect() {
  for (const {source} of streams.values()) source.close();
  streams.clear();
  pending.clear();
}
function syncStreams() {
  if (!actor || away || !window.EventSource || !publicURL(httpURL(location.href)) || !samePageActor(document)) {
    disconnect();
    return;
  }
  const desired = new Map();
  for (const node of document.querySelectorAll('#hum-root [data-hum-region][data-hum-events]')) {
    const name = attr(node, 'data-hum-region'), url = markedURL(attr(node, 'data-hum-events'));
    if (!url || region(document, name) !== node) continue;
    if (!desired.has(url.href)) desired.set(url.href, []);
    desired.get(url.href).push(name);
  }
  for (const [key, stream] of streams) {
    if (!desired.has(key) || stream.source.readyState === EventSource.CLOSED) {
      stream.source.close(); streams.delete(key);
    }
  }
  for (const [key, names] of desired) {
    const existing = streams.get(key);
    if (existing) { existing.names = names; continue; }
    const source = new EventSource(key);
    const stream = {source, names};
    streams.set(key, stream);
    const invalidate = () => {
      if (streams.get(key) !== stream) return;
      for (const name of stream.names) pending.add(name);
      flushRefresh();
    };
    source.onopen = invalidate; // Subscribe before reading: catch up on initial connect and every reconnect.
    source.onmessage = event => { if (event.origin === location.origin) invalidate(); };
  }
  flushRefresh();
}

function markEdit({target}) {
  const root = target.closest?.(liveSelector);
  if (!root) return;
  edited.add(target);
  const known = element.matches.call(target, controlsSelector);
  for (let node = root; node; node = node.parentElement?.closest(liveSelector)) {
    touched.add(node);
    if (!known) edited.add(node); // Unknown editors keep their original subtree.
  }
}
function draftKey(field) {
  const key = attr(field, 'data-hum-draft');
  return key && namePattern.test(key) && ['input','textarea','select'].includes(field.localName) ? key : null;
}
function disclosureKey(panel) {
  const key = attr(panel, 'data-hum-disclosure');
  return key && namePattern.test(key) ? key : null;
}
function disclosureSummary(node) {
  return node?.localName === 'summary' && node.matches('details[data-hum-disclosure] > summary:first-of-type') &&
    disclosureKey(node.parentElement);
}
function regionFocus(node) {
  const name = attr(node, 'data-hum-region');
  return name && region(document, name) === node && !node.isContentEditable &&
    !element.matches.call(node, 'input,textarea,select,button,a[href]');
}
function editing(node) {
  const active = document.activeElement;
  if (edited.has(node)) return true;
  for (const name of rejected) {
    const failed = region(document, name);
    if (failed && (element.contains.call(node, failed) || element.contains.call(failed, node))) return true;
  }
  // Native select pickers have no portable open-state API. Wait for blur.
  if (element.contains.call(node, active) && (active.localName === 'select' || composing.has(active) ||
      (!draftKey(active) && !disclosureSummary(active) && !regionFocus(active)))) return true;
  if (touched.has(node)) {
    for (const field of element.querySelectorAll.call(node, controlsSelector)) if (edited.has(field) && !draftKey(field)) return true;
  }
  return false;
}

const personalName = /account|user|login|e[-_]?mail|phone|address|billing|payment|card|cvc|cvv|xsrf|auth|verification|recovery|session|(?:^|[_-])(?:id|pin|key)(?:$|[_-])/i;
const accountFormPath = /\/(?:users?|profiles?|credentials?|register|sign[-_]?up|payments?|billing|passwords?)(?:\/|$)/i;
function publicDraftURL(value, base) {
  const url = value && httpURL(value, base);
  return publicURL(url) && !accountFormPath.test(decodeURIComponent(url.pathname)) ? url.href : null;
}
// Only regular local POST forms entirely owned by this replacement. Hidden
// anti-forgery fields can rotate: neither their names nor values identify a draft.
function draftAction(form, root, base, cache) {
  if (!form || !element.contains.call(root, form)) return null;
  if (cache.has(form)) return cache.get(form);
  let action = publicDraftURL(attr(form, 'action'), base);
  if (action && (attr(form, 'method')?.toLowerCase() !== 'post' || !targetOK(attr(form, 'target')) ||
      !/^(?:application\/x-www-form-urlencoded)?$/i.test(attr(form, 'enctype') || '') ||
      ['data-hum-publish','data-hum-after'].some(key => attr(form, key) !== null && !publicDraftURL(attr(form, key), base)))) action = null;
  if (action) for (const control of Reflect.get(HTMLFormElement.prototype, 'elements', form)) {
    const name = attr(control, 'name') || '';
    // Other submit destinations and account/credential workflows are not draft editors.
    if (attr(control, 'formaction') !== null || attr(control, 'formmethod') !== null || ['password','file','email','tel'].includes(control.type) ||
        !/^(?:on|off)?$/i.test(attr(control, 'autocomplete') || '') ||
        ((privateName.test(name) || personalName.test(name)) && !(control.type === 'hidden' && /csrf|xsrf/i.test(name))) ||
        (intentName.test(name) && logout.test(attr(control, 'value') || '')) || (control.type === 'submit' && logout.test(control.value))) { action = null; break; }
  }
  cache.set(form, action);
  return action;
}
function publicField(field) {
  const visit = attr(field.form, 'data-hum-visit');
  const target = visit !== null && region(field.ownerDocument, visit);
  return (visit === null || (target && element.contains.call(target, field))) &&
    ['text','textarea','checkbox','select-one'].includes(field.type) && field.name &&
    !privateName.test(field.name) && !personalName.test(field.name) && !privateName.test(field.id) && !personalName.test(field.id) &&
    !intentName.test(field.name) && /^(?:on|off)?$/i.test(attr(field, 'autocomplete') || '') &&
    !field.readOnly && !element.matches.call(field, ':disabled') && !field.closest('[hidden],[inert]');
}
function keyIndex(root, selector, keyOf) {
  const index = new Map();
  for (const node of element.querySelectorAll.call(root, selector)) {
    const key = keyOf(node);
    if (key) index.set(key, index.has(key) ? null : node); // Ambiguous identities never match.
  }
  return index;
}
const regionSelector = '[data-hum-region]';
const parentRegion = node => element.closest.call(Reflect.get(Node.prototype, 'parentElement', node), regionSelector);
function matchingRegion(owner, old, next, base) {
  const peer = owner === old ? next : region(next.ownerDocument, attr(owner, 'data-hum-region'));
  let a = owner, b = peer;
  while (a !== old) {
    const name = attr(a, 'data-hum-region'), events = attr(a, 'data-hum-events');
    if (!b || b === next || region(document, name) !== a || region(next.ownerDocument, name) !== b ||
        events !== attr(b, 'data-hum-events') || (events !== null && !publicDraftURL(events, base))) return null;
    a = parentRegion(a); b = parentRegion(b);
  }
  return b === next ? peer : null;
}
function restoreDisclosures(old, next, base, active) {
  const panels = element.querySelectorAll.call(old, disclosureSelector);
  let scopes, focus;
  const index = owner => keyIndex(owner, disclosureSelector, p => p.closest(regionSelector) === owner && disclosureKey(p));
  for (const panel of panels) {
    const previous = disclosureDefaults.get(panel), key = disclosureKey(panel);
    if (!key || previous?.page !== base || (previous.open === panel.open && active?.parentElement !== panel)) continue;
    const owner = panel.closest(regionSelector);
    scopes ??= new Map();
    if (!scopes.has(owner)) {
      const target = matchingRegion(owner, old, next, base);
      scopes.set(owner, target && [index(owner), index(target)]);
    }
    const pair = scopes.get(owner), peer = pair?.[1].get(key);
    if (!peer || pair[0].get(key) !== panel || panel.hasAttribute('name') || peer.hasAttribute('name') ||
        panel.closest('[hidden],[inert]') || peer.closest('[hidden],[inert]')) continue;
    if (previous.open !== panel.open) peer.open = panel.open;
    if (active?.parentElement === panel && disclosureSummary(active)) focus = peer.querySelector(':scope > summary');
  }
  return focus;
}
function copyEdit(from, to) {
  if (from.type === 'checkbox') {
    if (from.checked === from.defaultChecked) return false;
    to.checked = from.checked;
  } else if (from.type === 'select-one') {
    const selected = from.selectedOptions[0];
    if (!selected || !selected.hasAttribute('value') || selected.matches(':disabled')) return false;
    let first, defaultOption, occurrences = 0;
    for (const option of from.options) {
      if (!first && !option.matches(':disabled')) first = option;
      if (option.defaultSelected) defaultOption = option;
      if (option.value === selected.value) ++occurrences;
    }
    if (occurrences !== 1 || selected === (defaultOption || (from.size <= 1 && first))) return false;
    let match;
    for (const option of to.options) if (option.value === selected.value) {
      if (match || !option.hasAttribute('value') || option.matches(':disabled')) return false;
      match = option;
    }
    if (!match) return false;
    match.selected = true;
  } else {
    if (from.value === from.defaultValue) return false;
    to.value = from.value;
  }
  return true;
}
// Do not detach a focused, unchanged text editor: the browser's native editing
// transaction (including Undo) belongs to the mounted node, not its value.
// Keep only the path to that editor, and only if its complete opening markup
// still matches. Every sibling on that path comes from the prepared response.
function keepEditor(field, peer, old, next) {
  if (field.value !== peer.value || !Node.prototype.isEqualNode.call(field, peer)) return false;
  const at = (node, property) => Reflect.get(Node.prototype, property, node); // Forms can shadow DOM properties.
  const branch = [];
  let kept = field, fresh = peer;
  while (kept !== old && fresh !== next) {
    branch.push([kept, fresh]);
    kept = at(kept, 'parentElement'); fresh = at(fresh, 'parentElement');
    if (at(kept, 'nodeName') !== at(fresh, 'nodeName')) return false;
    const attrs = Reflect.get(element, 'attributes', kept);
    if (attrs.length !== Reflect.get(element, 'attributes', fresh).length) return false;
    for (const {name, value} of attrs) if (attr(fresh, name) !== value) return false;
  }
  if (kept !== old || fresh !== next) return false;
  for (const [a, b] of branch) {
    const dest = at(a, 'parentNode'), source = at(b, 'parentNode');
    if (disclosureDefaults.has(b)) disclosureDefaults.set(a, disclosureDefaults.get(b));
    let child;
    while ((child = at(dest, 'firstChild')) !== a) Node.prototype.removeChild.call(dest, child);
    while ((child = at(dest, 'lastChild')) !== a) Node.prototype.removeChild.call(dest, child);
    while ((child = at(source, 'firstChild')) !== b) element.before.call(a, child);
    while ((child = at(source, 'lastChild')) !== b) element.after.call(a, child);
  }
  return true;
}
function replaceLive(old, next, base) {
  const active = document.activeElement;
  let focus, selection;
  if (element.contains.call(old, active)) {
    const nested = regionFocus(active) && region(next.ownerDocument, attr(active, 'data-hum-region'));
    focus = nested && element.contains.call(next, nested) ? nested : next;
  }
  const events = attr(old, 'data-hum-events');
  const sameContext = events === attr(next, 'data-hum-events') && publicDraftURL(base, base);
  if (sameContext && publicDraftURL(events, base)) {
    focus = restoreDisclosures(old, next, base, active) || focus;
  }
  if (sameContext && (touched.has(old) || draftKey(active))) {
    const incoming = keyIndex(next, '[data-hum-draft]', draftKey), forms = new WeakMap();
    for (const [key, field] of keyIndex(old, '[data-hum-draft]', draftKey)) {
      const peer = incoming.get(key);
      if (!field || (!edited.has(field) && field !== active) || !peer || field.type !== peer.type || field.localName !== peer.localName ||
          field.name !== peer.name || attr(field, 'form') !== attr(peer, 'form') || !publicField(field) || !publicField(peer)) continue;
      const action = draftAction(field.form, old, document.baseURI, forms);
      if (!action || draftAction(peer.form, next, base, forms) !== action ||
          ['id','data-hum-publish','data-hum-after'].some(k => attr(field.form, k) !== attr(peer.form, k)) ||
          (field.type === 'checkbox' && field.value !== peer.value)) continue;
      if (edited.has(field) && copyEdit(field, peer)) markEdit({target:peer});
      if (field !== active) continue;
      focus = peer;
      if (field.selectionStart != null) selection = [field.selectionStart, field.selectionEnd, field.selectionDirection];
    }
  }
  if (selection && keepEditor(active, focus, old, next)) return;
  element.replaceWith.call(old, next);
  if (focus) {
    if (focus === next || attr(focus, 'data-hum-region') !== null) focus.tabIndex = -1;
    HTMLElement.prototype.focus.call(focus, {preventScroll:true});
    if (selection) focus.setSelectionRange(...selection);
  }
}

async function flushRefresh() {
  if (reading || writing || refresh || livePaused || away || !pending.size || shown !== location.href) return;
  const url = httpURL(shown);
  if (!publicURL(url)) return;
  const targets = new Map();
  for (const name of pending) {
    const old = region(document, name);
    if (!old || !attr(old, 'data-hum-events')) { pending.delete(name); continue; }
    if (editing(old)) continue;
    targets.set(name, old);
    pending.delete(name);
  }
  if (!targets.size) return;
  const controller = new AbortController();
  refresh = {controller, targets};
  try {
    const response = await fetch(url, {mode:'same-origin', credentials:'same-origin', redirect:'error',
      cache:'no-store', headers:{Accept:'text/html'}, signal:controller.signal});
    if (!response.ok || response.url !== url.href || !htmlResponse(response)) return;
    const html = await response.text();
    if (controller.signal.aborted || location.href !== url.href) return;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (!samePageActor(document) || !samePageActor(doc) || !doc.getElementById('hum-root')?.hasAttribute('data-hum-get')) {
      disconnect();
      livePaused = true;
      return;
    }
    for (const [name, old] of targets) {
      const next = region(doc, name);
      if (region(document, name) !== old || !next || !prepare(next, url.href)) continue;
      if (editing(old)) { pending.add(name); continue; }
      replaceLive(old, next, url.href);
    }
    syncStreams();
  } catch { /* A background read never navigates, retries a write or hides the current page. */ }
  finally {
    if (refresh?.controller === controller) { refresh = null; flushRefresh(); }
  }
}

document.addEventListener('input', markEdit);
document.addEventListener('change', markEdit);
document.addEventListener('compositionstart', event => { composing.add(event.target); });
document.addEventListener('compositionend', event => { composing.delete(event.target); if (pending.size) queueMicrotask(flushRefresh); });
document.addEventListener('reset', event => {
  // A canceled reset must not forget edits, and the server's fresh defaults remain native defaults.
  queueMicrotask(() => {
    if (!event.defaultPrevented && event.target instanceof HTMLFormElement) {
      for (const field of Reflect.get(HTMLFormElement.prototype, 'elements', event.target)) edited.delete(field);
      if (pending.size) flushRefresh();
    }
  });
});
document.addEventListener('focusout', () => { if (pending.size) queueMicrotask(flushRefresh); });
addEventListener('pagehide', () => { away = true; interruptedWrite = Boolean(writing); cancelRead(); disconnect(); });
addEventListener('pageshow', event => {
  if (!event.persisted) return;
  away = false;
  // The frozen document cannot confirm the outcome. Restore the GET bookmark,
  // never a disabled form or a stale success and never the original POST.
  if (interruptedWrite) location.reload(); else syncStreams();
});
if (actor && publicDraftURL(location.href, location.href)) {
  for (const panel of document.querySelectorAll(disclosureSelector)) rememberDisclosure(panel, location.href);
}
syncStreams();
