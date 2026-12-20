const root = document.getElementById('hum-root');
const alert = document.getElementById('hum-error');
let worker, pending, timer;

function showError(message) {
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.addEventListener('click', () => location.reload());
  alert.replaceChildren(message + ' ', reload);
  alert.hidden = false;
}

function stop(reason) {
  clearTimeout(timer);
  worker?.terminate();
  root.inert = true;
  if (pending) pending.reject(new Error(reason));
  else showError(reason);
  pending = null;
}

function frameDeadline() {
  clearTimeout(timer);
  timer = setTimeout(() => stop('The local worker timed out.'), 30_000);
}

// mount serializes events. A timeout is terminal: never deliver a delayed
// reply to the next action, or restart the model without the user's consent.
function exchange(event) {
  return new Promise((resolve, reject) => {
    pending = {resolve, reject};
    if (event) {
      frameDeadline();
      worker.postMessage(event);
    } else {
      timer = setTimeout(() => stop('The app took too long to load.'), 120_000);
    }
  });
}

try {
  const {mount} = await import('./hum.js');
  worker = new Worker(new URL('./machine.js', import.meta.url), {type: 'module'});
  worker.onerror = () => stop('The local worker could not run.');
  worker.onmessage = ({data}) => {
    if (data.ready) return frameDeadline();
    if (data.error) return stop(data.error);
    clearTimeout(timer);
    pending.resolve(data);
    pending = null;
  };
  const frame = await exchange();
  root.innerHTML = frame.html;
  root.dataset.humRevision = frame.revision;
  mount(root, exchange);
} catch (error) {
  root.replaceChildren();
  showError(`Could not start this app in your browser. ${error.message}`);
}
