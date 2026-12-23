// Rattle renders the initial feed. Only enhance pages containing the room.
if (document.getElementById('compose')) startRoom();

function startRoom() {
  const byId = id => document.getElementById(id);
  const entries = byId('entries'), empty = byId('empty'), toggle = byId('connection');
  const message = byId('message'), kind = byId('kind'), send = byId('send'), budget = byId('budget');
  const status = byId('status'), note = byId('connection-note'), feedback = byId('feedback');
  const encoder = new TextEncoder();
  const actor = byId('hum-root')?.dataset.humActor;
  const http = {mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store'};
  let link, retry, confirmation, pending, paused = false, live = false, delay = 1000;

  function draft() {
    const text = message.value, bytes = encoder.encode(text).length;
    const controls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(text);
    const blank = !/[^\p{White_Space}]/u.test(text);
    const invalid = bytes > 320 || controls || (bytes > 0 && blank);
    message.setAttribute('aria-invalid', String(invalid));
    budget.textContent = controls ? 'Remove control characters.' : bytes > 320 ? `${bytes - 320} bytes over the limit` :
      blank && bytes ? 'Write a message, not just spaces.' : `${bytes} / 320 UTF-8 bytes`;
    send.disabled = !live || !!pending || blank || invalid;
  }
  function state(label, detail) {
    live = label === 'Live';
    status.textContent = label;
    status.classList.toggle('live', live);
    note.textContent = detail;
    toggle.hidden = false;
    toggle.textContent = paused ? 'Reconnect' : 'Pause live updates';
    entries.setAttribute('aria-live', live ? 'polite' : 'off');
    draft();
  }
  // HTMLLIElement.value is a signed long; Relay's sequence is an unsigned u32.
  const rowId = row => Number(row?.getAttribute('value') ?? 0);
  function insert(list, entry) {
    // Commits can reach the socket while the history GET is in flight. Keep one
    // row per server ID, newest first, bounded even during a slow history load.
    let at = list.firstElementChild;
    while (at && rowId(at) > entry.id) at = at.nextElementSibling;
    if ((at && rowId(at) === entry.id) || (!at && list.childElementCount === 24)) return;
    const row = document.createElement('li'), line = document.createElement('div');
    row.setAttribute('value', String(entry.id));
    line.className = 'entry-line';
    const type = document.createElement('span'), number = document.createElement('small'), body = document.createElement('p');
    type.className = 'kind';
    type.textContent = entry.kind;
    number.textContent = `#${String(entry.id).padStart(3, '0')}`;
    body.textContent = entry.body;
    line.append(type, number);
    row.append(line, body);
    list.insertBefore(row, at);
    if (list.childElementCount > 24) list.lastElementChild.remove();
  }
  function disconnect() {
    clearTimeout(retry);
    clearTimeout(confirmation);
    const old = link;
    link = undefined; // Invalidate all callbacks before closing or aborting I/O.
    if (old) {
      clearTimeout(old.timer);
      clearTimeout(old.echoDeadline);
      old.abort.abort();
      old.transport?.close();
    }
    if (pending) {
      feedback.textContent = `No confirmation received. Check the feed before posting again.\n${pending.kind}: ${pending.body}`;
      pending = undefined;
    }
  }
  function stop(reason) {
    paused = true;
    disconnect();
    state('Disconnected', reason);
  }
  function retryLater() {
    disconnect();
    if (!navigator.onLine) return state('Offline', 'Your draft stays here. The feed will catch up when the network returns.');
    state('Disconnected', 'Reconnecting automatically. Your draft stays here.');
    retry = setTimeout(() => connect(), delay);
    delay = Math.min(delay * 2, 30000);
  }
  function denied(response) {
    if (response.status !== 401 && response.status !== 403 && response.headers.get('X-Hum-Visit') !== 'reload') return false;
    stop('Room access changed. Sign in or reload before reconnecting. Your draft stays here.');
    return true;
  }
  function confirm(id) {
    clearTimeout(confirmation);
    if (message.value === pending.body && kind.value === pending.kind) message.value = '';
    pending = undefined;
    feedback.textContent = id ? `Posted update #${id}.` : 'Update accepted.';
    draft();
  }
  function valid(entry) {
    return Number.isSafeInteger(entry?.id) && entry.id > 0 && typeof entry.kind === 'string' && typeof entry.body === 'string';
  }
  async function catchUp(c) {
    const previous = rowId(entries.firstElementChild);
    state('Connecting', 'Catching up on saved updates.');
    try {
      const response = await fetch('/history', {...http, signal: AbortSignal.any([c.abort.signal, AbortSignal.timeout(10000)])});
      if (link !== c || denied(response)) return;
      if (!response.ok) throw Error('History unavailable');
      const saved = await response.json();
      if (link !== c) return;
      if (!Array.isArray(saved) || saved.length > 24 || !saved.every((e, i) => valid(e) && (!i || e.id === saved[i - 1].id + 1)))
        throw Error('Invalid history');
      for (const entry of saved) insert(c.staging, entry);
      // Do not declare a partial snapshot live. A second subscription/read
      // recovers a gap even if live deliveries outran a stale history read.
      const rows = c.staging.children, oldest = rowId(c.staging.lastElementChild);
      if (rows.length && (rowId(rows[0]) - oldest + 1 !== rows.length ||
          (rows.length < 24 && oldest > (saved.at(-1)?.id ?? 0) + 1))) throw Error('Incomplete history');
      entries.replaceChildren(...rows);
      c.staging = null;
      empty.hidden = entries.childElementCount > 0;
      const gap = rowId(entries.firstElementChild) < previous ? ' The room history was reset.' :
        oldest > previous + 1 ? ` Updates #${previous + 1}–#${oldest - 1} are no longer retained.` : '';
      state('Live', `${c.events ? 'Connected over SSE; posts use HTTP.' : 'Connected over WebSocket.'} Newest first.${gap}`);
      // A flapping connection should not reset backoff just by opening.
      clearTimeout(c.timer);
      c.timer = setTimeout(() => { delay = 1000; }, 10000);
    } catch { if (link === c) retryLater(); }
  }
  function receive(c, event) {
    if (link !== c) return;
    let update;
    try { update = JSON.parse(event.data); } catch { return retryLater(); }
    if (!valid(update?.entry)) return retryLater();
    const {entry, tag} = update;
    const newest = rowId(entries.firstElementChild);
    if (!c.staging && entry.id > newest + 1) {
      c.staging = document.createElement('ol');
      catchUp(c);
    }
    if (c.staging || entry.id > newest) insert(c.staging ?? entries, entry);
    if (!c.staging) empty.hidden = true;
    if (c.echoDeadline && tag === c.echoTag) {
      clearTimeout(c.echoDeadline);
      c.echoDeadline = undefined;
    }
    if (pending && tag === pending.tag && entry.body === pending.body && entry.kind === pending.kind) confirm(entry.id);
  }
  function connect(events = false) {
    disconnect();
    if (!navigator.onLine) return retryLater();
    const c = link = {events, abort: new AbortController(), staging: document.createElement('ol')};
    state('Connecting', 'Opening the room and catching up on saved updates.');
    const failed = () => {
      if (link !== c) return;
      if (!events && !c.open) return connect(true); // Failed upgrade or unavailable browser API.
      retryLater();
    };
    try {
      const url = new URL('/socket', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      c.transport = events ? new EventSource('/events') : new WebSocket(url);
    } catch { return failed(); }
    c.timer = setTimeout(failed, 10000); // A proxy may neither accept nor reject an upgrade.
    c.transport.addEventListener('message', event => receive(c, event));
    c.transport.addEventListener('open', () => {
      if (link !== c) return;
      clearTimeout(c.timer);
      c.open = true;
      catchUp(c); // Subscribe first; stage arrivals until history has been merged.
    });
    if (events) c.transport.addEventListener('error', async () => {
      if (link !== c) return;
      c.transport.close(); // Only our retry timer reconnects, never EventSource's internal loop.
      if (!c.open) {
        // EventSource deliberately hides HTTP status. Distinguish expired
        // credentials from a temporary outage without another subscription.
        try {
          const res = await fetch('/events', {...http, method:'HEAD', signal:AbortSignal.any([c.abort.signal, AbortSignal.timeout(5000)])});
          if (link !== c || denied(res)) return;
        } catch { /* A network error follows the ordinary backoff path. */ }
      }
      failed();
    });
    else c.transport.addEventListener('close', event => {
      if (link !== c) return;
      if (event.code === 1008) return stop('Access expired or the update was rejected. Check access and your draft, then reconnect.');
      failed();
    });
  }
  byId('compose').addEventListener('submit', async event => {
    event.preventDefault();
    draft();
    const c = link;
    if (send.disabled || !c) return;
    const tag = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    const sent = pending = {tag, kind: kind.value, body: message.value};
    feedback.textContent = 'Waiting for the room to confirm…';
    draft();
    confirmation = setTimeout(retryLater, 15000);
    try {
      const body = JSON.stringify(sent);
      if (!c.events) {
        if (c.transport.readyState !== WebSocket.OPEN) return retryLater();
        c.transport.send(body);
        return;
      }
      const headers = {'Content-Type': 'text/plain'};
      if (actor) headers['X-Hum-Visit'] = actor;
      const response = await fetch('/socket', {...http, method: 'POST', headers, body, signal: c.abort.signal});
      if (link !== c || pending !== sent) return; // Echo, pause or disconnect won the race.
      if (response.status === 204) {
        confirm();
        // HTTP can finish before the SSE echo, or a proxy can buffer it
        // indefinitely. Bound the wait from the first such acceptance. A
        // later echo either includes the missing IDs or triggers gap repair.
        c.echoTag = sent.tag;
        c.echoDeadline ??= setTimeout(() => {
          c.echoDeadline = undefined;
          if (link !== c) return;
          if (c.staging) return connect(true);
          c.staging = document.createElement('ol');
          catchUp(c);
        }, 1200);
        return;
      }
      if (response.status >= 400 && response.status < 500) {
        clearTimeout(confirmation);
        pending = undefined;
        feedback.textContent = `Update not accepted (${response.status}).\n${sent.kind}: ${sent.body}`;
        if (!denied(response)) draft();
      } else retryLater();
    } catch { if (link === c && pending === sent) retryLater(); } // Never retry the POST.
  });
  message.addEventListener('input', draft);
  toggle.addEventListener('click', () => {
    if (paused) { paused = false; delay = 1000; return connect(); }
    paused = true;
    disconnect();
    state('Paused', 'Your draft and saved feed stay here. Reconnect to catch up.');
  });
  window.addEventListener('offline', () => { if (!paused) retryLater(); });
  window.addEventListener('online', () => { if (!paused) connect(); });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', event => { if (event.persisted && !paused) connect(); });
  connect();
}
