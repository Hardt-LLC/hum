const root = document.getElementById('hum-root');
const offline = !root.hasAttribute('data-hum-session');
const feedback = document.createElement('div');
feedback.id = 'feedback';
feedback.setAttribute('role', 'status');
document.body.append(feedback);
let clearFeedback;
root.addEventListener('click', async event => {
  const button = event.target.closest('.copy');
  if (!button) return;
  const source = button.parentElement.querySelector('code, .prompt');
  try {
    await navigator.clipboard.writeText(source.textContent);
    feedback.textContent = 'Copied to clipboard';
  } catch {
    window.getSelection().selectAllChildren(source);
    feedback.textContent = 'Text selected. Use your device’s Copy command.';
  }
  clearTimeout(clearFeedback);
  clearFeedback = setTimeout(() => { feedback.textContent = ''; }, 2200);
});

// The static site links straight to the movie without JS. Only load it on request.
const film = root.querySelector('.film:not([download])');
if (film && typeof HTMLDialogElement !== 'undefined') film.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  const player = document.createElement('dialog');
  player.className = 'player';
  player.setAttribute('aria-label', 'Team inbox demo');
  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.autoplay = true;
  video.src = film.href;
  const download = document.createElement('a');
  download.href = film.href;
  download.download = 'inbox.mp4';
  download.textContent = 'Download MP4';
  const close = document.createElement('button');
  close.textContent = 'Close';
  close.autofocus = true;
  close.addEventListener('click', () => player.close());
  const footer = document.createElement('footer');
  footer.append(download, close);
  player.append(video, footer);
  player.addEventListener('close', () => {
    video.pause();
    player.remove();
  });
  document.body.append(player);
  player.showModal();
});

const tablist = root.querySelector('[role="tablist"]');
if (tablist) {
  const tabs = [...tablist.children];
  // The export has no server. Switch between the three pre-rendered Hum panels.
  if (offline) tablist.addEventListener('click', event => {
    if (!tabs.includes(event.target)) return;
    for (const tab of tabs) {
      const selected = event.target === tab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(tab.getAttribute('aria-controls'));
      panel.hidden = !selected;
      document.getElementById(panel.getAttribute('aria-describedby')).hidden = !selected;
    }
  });
  tablist.addEventListener('keydown', event => {
    const i = tabs.indexOf(event.target);
    const position = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (position === undefined) return;
    event.preventDefault();
    const tab = tabs[(position + tabs.length) % tabs.length];
    tab.focus({ preventScroll: true });
    tab.click();
  });
}

const gallery = root.querySelector('#examples');
if (gallery) {
  const tools = gallery.querySelector('.gallery-tools');
  const search = tools.querySelector('input');
  const modes = tools.querySelectorAll('.gallery-modes button');
  const status = tools.querySelector('[role=status]');
  const reset = tools.querySelector('.gallery-reset');
  const entries = Array.from(gallery.querySelectorAll('article'), card => ({
    card, text: card.textContent.toLowerCase(),
    demo: !!card.querySelector('.gallery-demo'), starter: !!card.querySelector('[download]'),
  }));
  let mode = 'all', query = search.value;
  function filterExamples() {
    const words = query.trim().toLowerCase().split(/\s+/);
    let count = 0;
    for (const entry of entries) {
      entry.card.hidden = !(mode === 'all' || entry[mode]) || !words.every(word => entry.text.includes(word));
      if (!entry.card.hidden) count++;
    }
    for (const button of modes) button.setAttribute('aria-pressed', String(button.value === mode));
    status.textContent = count ? `${count} ${count === 1 ? 'example' : 'examples'}` : 'No matching examples.';
    reset.hidden = mode === 'all' && query === '';
    tools.hidden = false;
  }
  search.addEventListener('input', () => { query = search.value; filterExamples(); });
  for (const button of modes) button.addEventListener('click', () => { mode = button.value; filterExamples(); });
  reset.addEventListener('click', () => {
    mode = 'all';
    search.value = query = '';
    filterExamples();
    search.focus();
  });
  // A live counter step reapplies the original Rattle markup, including visibility.
  root.addEventListener('hum:render', () => { search.value = query; filterExamples(); });
  filterExamples();
}

const dialog = root.querySelector('dialog');
if (dialog && !offline) setupSearch();

// Static guides import this module with the book's shared search index.
export function setupSearch(index) {
  const sidebar = root.querySelector('.sidebar details');
  const small = matchMedia('(max-width: 48rem)');
  const sizeSidebar = () => { sidebar.open = !small.matches; };
  sizeSidebar();
  small.addEventListener('change', sizeSidebar);

  const input = dialog.querySelector('input');
  const results = dialog.querySelector('nav');
  const status = dialog.querySelector('[role=status]');
  const open = root.querySelector('.open-search');
  const current = () => {
    for (const link of root.querySelectorAll('.toc a')) {
      if (link.hash === location.hash) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  };
  current();
  window.addEventListener('hashchange', current);
  root.addEventListener('hum:render', current);

  if (offline) {
    const topics = Array.from(results.children, link => ({link, text: index[link.getAttribute('href')]}));
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      const words = query.split(/\s+/);
      const matches = topics.filter(topic => words.every(word => topic.text.includes(word)));
      status.textContent = !query ? 'Browse sections' : matches.length
        ? `${matches.length} ${matches.length === 1 ? 'result' : 'results'}`
        : 'No results. Try a different word or an API name.';
      results.replaceChildren(...matches.map(topic => topic.link));
    });
  }
  function showSearch() {
    dialog.showModal();
    input.focus();
    input.select();
  }
  open.addEventListener('click', showSearch);
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  results.addEventListener('click', event => {
    if (event.target.closest('a')) dialog.close();
  });
  const error = document.getElementById('hum-error');
  let openFirst = false;
  input.addEventListener('input', () => { openFirst = false; results.scrollTop = 0; });
  dialog.addEventListener('close', () => { openFirst = false; });
  function finishSearch() {
    if (!dialog.open || root.hasAttribute('aria-busy')) return;
    // A failed request leaves the previous results in place. Dismiss the modal
    // so the runtime's error and reload button are accessible.
    if (error && !error.hidden) dialog.close();
    else if (openFirst) results.firstElementChild?.click();
    openFirst = false;
  }
  if (!offline) new MutationObserver(finishSearch).observe(root, {attributeFilter: ['aria-busy']});
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented) return;
    if (!dialog.open) {
      if (event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key === 'k')) {
        event.preventDefault();
        showSearch();
      }
      return;
    }
    if (event.target === input && event.key === 'Enter') {
      event.preventDefault();
      openFirst = true;
      finishSearch();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const down = event.key === 'ArrowDown';
      const link = event.target.closest('a');
      const target = link ? (down ? link.nextElementSibling : link.previousElementSibling)
        : (down ? results.firstElementChild : results.lastElementChild);
      (target ?? input).focus();
    }
  });
}
