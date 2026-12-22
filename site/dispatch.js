const root = document.getElementById('app');
const loading = document.createElement('p');
loading.setAttribute('role', 'status');
loading.textContent = 'Starting Rattle and SQLite…';
root.replaceChildren(loading);
const worker = new Worker(new URL('./dispatch-worker.js', import.meta.url), {type: 'module'});
const route = () => location.hash === '#/api/notes' ? '/api/notes' : '/';
const lesson = document.getElementById('lesson');
const formElement = lesson.querySelector('form');
const example = formElement.elements.example;
const output = lesson.querySelector('output');
const workbench = document.getElementById('workbench');
const apiForm = workbench.querySelector('form');
const {verb, resource, identifier, payload} = apiForm.elements;
const apiStatus = workbench.querySelector('output');
const response = workbench.querySelector('samp');
const restore = apiForm.querySelector('[type=button]');
const examples = new Map([
  ['POST collection', '{\n  "body": "Check the loading bay lights."\n}'],
  ['PATCH collection', '[\n  {"id": 2, "status": "resolved"},\n  {"id": 3, "status": "resolved"}\n]'],
  ['PATCH item', '{\n  "status": "resolved"\n}'],
]);
const drafts = new Map();
let currentBody, boardDraft, busy = true, requested, stage = 0, note;

function selectRequest() {
  if (currentBody) drafts.set(currentBody, payload.value);
  const key = `${verb.value} ${resource.value}`;
  currentBody = examples.has(key) ? key : null;
  payload.value = drafts.get(key) ?? examples.get(key) ?? '';
  payload.parentElement.hidden = restore.hidden = document.getElementById('body-limit').hidden = !currentBody;
  identifier.parentElement.hidden = resource.value !== 'item';
  document.getElementById('route-help').textContent = resource.value === 'item'
    ? 'Use PATCH to change a status or DELETE to remove a resolved note. Find IDs with GET /api/notes.'
    : 'Use GET to list notes, POST to create one or PATCH to change several statuses at once.';
}

function notSent(message) {
  apiStatus.textContent = `Not sent · ${message}`;
  response.textContent = '';
}

verb.addEventListener('change', selectRequest);
resource.addEventListener('change', selectRequest);
restore.addEventListener('click', () => { payload.value = examples.get(currentBody); payload.focus(); });
apiForm.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const item = resource.value === 'item';
  if (item && !/^[0-9]{1,10}$/.test(identifier.value)) {
    notSent('Enter a numeric note ID (up to 10 digits).');
    identifier.focus();
    return;
  }
  const body = currentBody ? payload.value : '';
  // The editor allows one extra unit so an oversized paste never becomes a valid, truncated request.
  if (body.length >= payload.maxLength) return notSent('Keep the JSON body within 4 KiB of UTF-8.');
  apiStatus.textContent = 'Running request…';
  response.textContent = '';
  send(item ? `/api/notes/${identifier.value}` : '/api/notes', undefined, {method:verb.value, body});
});
selectRequest();

function exercise() {
  if (!stage) return {method:'POST', body:{body:example.value}};
  const body = [{id:note, status:'resolved'}];
  if (stage === 1) body.push({id:2147483646, status:'resolved'});
  return {method:'PATCH', body};
}

function promptStep() {
  const steps = [
    ['1 / 3 · Add a note through the same router as the form below.', 'Create a note'],
    ['2 / 3 · The second ID is missing. Will the first change stick?', 'Try both changes'],
    ['3 / 3 · Remove the missing ID and send only the valid change.', 'Resolve this note'],
    ['Compare the saved note on the board or open View JSON.', 'Start again'],
  ];
  lesson.querySelector('#step').textContent = steps[stage][0];
  formElement.querySelector('button').textContent = steps[stage][1];
  example.parentElement.hidden = stage !== 0;
  const request = exercise();
  lesson.querySelector('#request').textContent = stage === 3 ? '' :
    `${request.method} /api/notes\n${JSON.stringify(request.body, null, 2)}`;
}

function feedback({result, notes}) {
  const value = result.body && JSON.parse(result.body);
  if (result.status === 201) note = value.id;
  const saved = notes.find(row => row.id === note);
  if (saved && result.status === [201, 409, 204][stage]) {
    output.textContent = `${result.status} · ${result.status === 409 ? 'Batch rolled back. ' : ''}GET /api/notes → #${note} is ${saved.status}.`;
    stage++;
  } else {
    const field = value?.field ? `${value.field}: ` : '';
    output.textContent = `${result.status} · ${field}${value?.error || 'Check the board and try again.'}`;
    if (!saved) { stage = 0; note = undefined; }
  }
  promptStep();
}

example.addEventListener('input', promptStep);
formElement.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  if (stage === 3) {
    stage = 0;
    note = undefined;
    output.textContent = '';
    promptStep();
    example.focus();
  } else {
    const {method, body} = exercise();
    send('/api/notes', undefined, {method, body:JSON.stringify(body)}, true);
  }
});
promptStep();

function send(path, form, api, guided = false) {
  if (!busy) {
    const field = root.querySelector('#note');
    if (field) boardDraft = path === '/notes' && form !== undefined ? undefined : field.value;
  }
  busy = true;
  requested = route();
  root.inert = true;
  root.setAttribute('aria-busy', 'true');
  apiForm.inert = formElement.inert = true;
  worker.postMessage({path, form, api, guided});
}

function stop() {
  worker.terminate();
  workbench.hidden = lesson.hidden = true;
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
  if (data.lesson) feedback(data.lesson);
  if (data.inputError) notSent(data.inputError);
  if (data.api) {
    const {method, path, result} = data.api;
    apiStatus.textContent = `HTTP ${result.status} · ${method} ${path}`;
    response.textContent = result.kind === 'empty' ? 'No response body.' : JSON.stringify(JSON.parse(result.body), null, 2);
  }
  if (data.ready || requested !== route()) return send(route());
  apiForm.inert = formElement.inert = false;
  if (data.kind === 'html') {
    // Only the compiled board renders markup. The console response is always text.
    root.innerHTML = data.body;
    const field = root.querySelector('#note');
    field.maxLength = 4096;
    if (boardDraft !== undefined) field.value = boardDraft;
    for (const link of root.querySelectorAll('a[href^="/"]')) link.href = '#' + link.getAttribute('href');
  } else if (data.kind === 'json') {
    const back = document.createElement('a');
    back.href = '#/';
    back.textContent = 'Back to handoff';
    const json = document.createElement('pre');
    json.textContent = JSON.stringify(JSON.parse(data.body), null, 2);
    root.replaceChildren(back, json);
  } else if (!data.api && !data.inputError) return stop();
  if (data.kind) workbench.hidden = lesson.hidden = data.kind !== 'html';
  busy = false;
  root.inert = false;
  root.removeAttribute('aria-busy');
  // The user can move to either disclosure while the forms are inert.
  if (document.activeElement !== document.body && !apiForm.contains(document.activeElement) &&
      !formElement.contains(document.activeElement) && !root.contains(document.activeElement)) return;
  if (data.api) apiForm.querySelector('[type=submit]').focus({preventScroll:true});
  else if (data.inputError) payload.focus({preventScroll:true});
  else if (data.lesson) formElement.querySelector('button').focus({preventScroll:true});
  else root.querySelector('[aria-invalid]')?.focus();
};
root.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const form = new FormData(event.target, event.submitter);
  send(event.target.getAttribute('action'), new URLSearchParams(form).toString());
});
window.addEventListener('hashchange', () => { if (!busy) send(route()); });
