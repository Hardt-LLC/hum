// Opt-in enhancement for hosted Hum pages. History holds region names, never HTML or form data.
const namePattern = /^[A-Za-z0-9_-]+$/;
const accountPath = /\/(?:_hum|accounts?|auth|session|log[-_]?out|sign[-_]?out|log[-_]?in|sign[-_]?in)(?:\/|$)/i;
const privateName = /password|passwd|passphrase|credential|secret|token|csrf|otp|^(?:pass|pin|key|authorization|session(?:[_-]?id)?)$|(?:api|access|private)[_-]?key|log[-_]?out|sign[-_]?out/i;
const logout = /^(?:log[-_]?out|sign[-_]?out)$/i;
const accountAction = (key, value) => /^(?:action|intent|op|operation)$/i.test(key) && logout.test(value);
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
const attrs = new Set('id class title role lang for form type name value placeholder maxlength min max step rows autocomplete disabled readonly checked selected multiple required hidden open tabindex width height download closedby accept method enctype alt target rel referrerpolicy ping accept-charset novalidate formmethod formenctype formtarget formnovalidate'.split(' '));
const element = Element.prototype;
const attr = (node, key) => node ? element.getAttribute.call(node, key) : null;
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
  }
  return true;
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
  const {name, url, body, trigger, traversing = false} = request;
  // Only a newer read may supersede a read. Don't invalidate an outstanding
  // POST: consume its response before running the last requested filter.
  if (writing) {
    if (!body) queued = request;
    return;
  }
  const id = ++generation;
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
      const response = await fetch(url, {method: body ? 'POST' : 'GET', body, mode: 'same-origin',
        credentials: 'same-origin', headers: body ? {Accept: 'text/html', 'X-Hum-Visit': actor} : {Accept: 'text/html'},
        cache: 'no-store', signal: controller?.signal});
      if (id !== generation) return;
      destination = httpURL(response.url);
      const validation = response.status >= 400 && response.status < 500 && ![401, 403].includes(response.status);
      if (!publicURL(destination) || (!response.ok && !validation) ||
          response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/html' ||
          /^attachment\b/i.test(response.headers.get('content-disposition') || '')) {
        if (body && !response.redirected) destination = [401, 403].includes(response.status) || response.headers.get('X-Hum-Visit') === 'reload'
          ? httpURL(location.href) : null;
        throw Error('Not a visit page');
      }
      const finalURL = destination.href;
      if (body && !response.redirected) destination = null; // POST-only URLs are not bookmarks or GET fallbacks.
      const html = await response.text();
      if (id !== generation) return;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const old = region(document, name), next = region(doc, name);
      if (doc.getElementById('hum-root')?.dataset.humActor !== actor || doc.querySelector('input[type="password" i]')) {
        destination ??= httpURL(location.href);
        throw Error('Page identity changed');
      }
      if (!old || !next || !prepare(next, finalURL)) throw Error('Missing region');
      const focus = document.activeElement;
      const moveFocus = focus === document.body || old.contains(focus) || focus === trigger || focus?.form === trigger;
      if (!queued?.traversing) remember(name, traversing && !response.redirected ? location.href : destination?.href ?? location.href, traversing);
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
  if (body) result.then(accepted => {
    for (const button of writing) button.disabled = false;
    const next = queued;
    queued = writing = null;
    // A filter must not hide a rejected draft or a lost-response warning.
    if (!next || id !== generation) return;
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
  event.preventDefault();
  if (method === 'get') url.search = fields.toString();
  start({name, url, body: method === 'post' ? fields : undefined, trigger: submitter || form});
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
addEventListener('hashchange', fragmentChanged);
addEventListener('pagehide', cancelRead);
