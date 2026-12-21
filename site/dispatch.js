const root = document.getElementById('app');
const worker = new Worker(new URL('./dispatch-worker.js', import.meta.url), {type: 'module'});
const route = () => location.hash === '#/api/notes' ? '/api/notes' : '/';
const lesson = document.getElementById('lesson');
const form = lesson.querySelector('form');
const example = form.elements.example;
const output = lesson.querySelector('output');
let busy = true, requested, stage = 0, note;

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
  form.querySelector('button').textContent = steps[stage][1];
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
    const field = value.field ? `${value.field}: ` : '';
    output.textContent = `${result.status} · ${field}${value.error || 'Check the board and try again.'}`;
    if (!saved) { stage = 0; note = undefined; }
  }
  promptStep();
}

example.addEventListener('input', promptStep);
form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  if (stage === 3) {
    stage = 0;
    note = undefined;
    output.textContent = '';
    promptStep();
    example.focus();
  } else send('/', undefined, exercise());
});
promptStep();

function send(path, form, api) {
  busy = true;
  requested = route();
  root.inert = true;
  root.setAttribute('aria-busy', 'true');
  lesson.inert = true;
  worker.postMessage({path, form, api});
}

function stop() {
  worker.terminate();
  lesson.hidden = true;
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
  if (data.ready || requested !== route()) return send(route());
  lesson.hidden = data.kind !== 'html';
  lesson.inert = false;
  if (data.kind === 'html') {
    // Only the compiled example renders markup. Input is escaped by View.
    const draft = data.lesson && root.querySelector('#note')?.value;
    root.innerHTML = data.body;
    if (draft) root.querySelector('#note').value = draft;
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
  if (data.lesson) form.querySelector('button').focus({preventScroll:true});
  else root.querySelector('[aria-invalid]')?.focus();
};
root.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const form = new FormData(event.target, event.submitter);
  send(event.target.getAttribute('action'), new URLSearchParams(form).toString());
});
window.addEventListener('hashchange', () => { if (!busy) send(route()); });
