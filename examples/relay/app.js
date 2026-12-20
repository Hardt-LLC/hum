// Rattle renders the initial feed. Only enhance pages containing the room.
if (document.getElementById('compose')) startRoom();

function startRoom() {
  const byId = id => document.getElementById(id);
  const entries = byId('entries'), empty = byId('empty'), toggle = byId('connection');
  const message = byId('message'), kind = byId('kind'), send = byId('send'), budget = byId('budget');
  const status = byId('status'), note = byId('connection-note'), feedback = byId('feedback');
  const encoder = new TextEncoder();
  let socket, load, retry, confirmation, pending, paused = false, live = false, delay = 1000;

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
    toggle.textContent = socket ? 'Pause live updates' : 'Reconnect';
    entries.setAttribute('aria-live', live ? 'polite' : 'off');
    draft();
  }
  function insert(list, entry) {
    // Commits can reach the socket while the history GET is in flight. Keep one
    // row per server ID, newest first, bounded even during a slow history load.
    let at = list.firstElementChild;
    while (at && Number(at.getAttribute('value')) > entry.id) at = at.nextElementSibling;
    if ((at && Number(at.getAttribute('value')) === entry.id) || (!at && list.childElementCount === 24)) return;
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
    load?.abort();
    load = undefined;
    const old = socket;
    socket = undefined;
    old?.close();
    if (pending) {
      feedback.textContent = `No confirmation received. Check the feed before posting again.\n${pending.kind}: ${pending.body}`;
      pending = undefined;
    }
  }
  function retryLater() {
    disconnect();
    if (!navigator.onLine) return state('Offline', 'Your draft stays here. The feed will catch up when the network returns.');
    state('Disconnected', 'Reconnecting automatically. Your draft stays here.');
    retry = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30000);
  }
  function connect() {
    disconnect();
    paused = false;
    if (!navigator.onLine) return retryLater();
    const url = new URL('/socket', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    socket = ws;
    state('Connecting', 'Opening the room and catching up on saved updates.');
    let staging = document.createElement('ol');
    ws.addEventListener('message', event => {
      if (socket !== ws) return;
      const {entry, tag} = JSON.parse(event.data);
      insert(staging ?? entries, entry);
      if (!staging) empty.hidden = true;
      if (tag === pending?.tag) {
        clearTimeout(confirmation);
        if (message.value === pending.body && kind.value === pending.kind) message.value = '';
        pending = undefined;
        feedback.textContent = `Posted update #${entry.id}.`;
        draft();
      }
    });
    ws.addEventListener('open', async () => {
      if (socket !== ws) return;
      // Subscribe before reading so there's no gap between replay and live delivery.
      load = new AbortController();
      try {
        const response = await fetch('/history', {cache: 'no-store', redirect: 'error',
          signal: AbortSignal.any([load.signal, AbortSignal.timeout(10000)])});
        if (!response.ok) throw new Error('History unavailable');
        const saved = await response.json();
        if (socket !== ws) return;
        for (const entry of saved) insert(staging, entry);
        entries.replaceChildren(...staging.children);
        staging = null;
        empty.hidden = entries.childElementCount > 0;
        delay = 1000;
        state('Live', 'Newest first. The room keeps its latest 24 updates.');
      } catch {
        if (socket === ws) retryLater();
      }
    });
    ws.addEventListener('close', event => {
      if (socket !== ws) return;
      if (event.code !== 1008) return retryLater();
      disconnect();
      state('Disconnected', 'Access expired or the update was rejected. Check access and your draft, then reconnect.');
    });
  }
  byId('compose').addEventListener('submit', event => {
    event.preventDefault();
    draft();
    if (send.disabled || socket?.readyState !== WebSocket.OPEN) return;
    const tag = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    pending = {tag, kind: kind.value, body: message.value};
    socket.send(JSON.stringify(pending));
    feedback.textContent = 'Waiting for the room to confirm…';
    draft();
    confirmation = setTimeout(retryLater, 15000); // Never resend an uncertain write.
  });
  message.addEventListener('input', draft);
  toggle.addEventListener('click', () => {
    if (!socket) return connect();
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
