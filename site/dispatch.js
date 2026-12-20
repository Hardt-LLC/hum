const root = document.getElementById('app');
const worker = new Worker(new URL('./dispatch-worker.js', import.meta.url), {type: 'module'});
const route = () => location.hash === '#/api/notes' ? '/api/notes' : '/';
let busy = true, requested;

function send(path, form) {
  busy = true;
  requested = route();
  root.inert = true;
  root.setAttribute('aria-busy', 'true');
  worker.postMessage({path, form});
}

function stop() {
  worker.terminate();
  const error = document.createElement('p');
  error.setAttribute('role', 'alert');
  error.textContent = 'Dispatch stopped. Reload to start with a fresh database.';
  const reload = document.createElement('button');
  reload.textContent = 'Reload';
  reload.onclick = () => location.reload();
  root.replaceChildren(error, reload);
  root.inert = false;
  root.removeAttribute('aria-busy');
}

worker.onerror = stop;
worker.onmessage = ({data}) => {
  if (data.error) return stop();
  if (data.ready || requested !== route()) return send(route());
  if (data.kind === 'html') {
    // Only the compiled example renders markup. Input is escaped by View.
    root.innerHTML = data.body;
    for (const link of root.querySelectorAll('a[href^="/"]')) link.href = '#' + link.getAttribute('href');
  } else if (data.kind === 'json') {
    const back = document.createElement('a');
    back.href = '#/';
    back.textContent = 'Back to handoff';
    const json = document.createElement('pre');
    json.textContent = JSON.stringify(JSON.parse(data.body), null, 2);
    root.replaceChildren(back, json);
  } else return stop();
  busy = false;
  root.inert = false;
  root.removeAttribute('aria-busy');
  root.querySelector('[aria-invalid]')?.focus();
};
root.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const form = new FormData(event.target, event.submitter);
  send(event.target.getAttribute('action'), new URLSearchParams(form).toString());
});
window.addEventListener('hashchange', () => { if (!busy) send(route()); });
