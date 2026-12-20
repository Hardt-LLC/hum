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
  const code = button.parentElement.querySelector('code');
  try {
    await navigator.clipboard.writeText(code.textContent);
    feedback.textContent = 'Copied to clipboard';
  } catch {
    window.getSelection().selectAllChildren(code);
    feedback.textContent = 'Text selected. Use your device’s Copy command.';
  }
  clearTimeout(clearFeedback);
  clearFeedback = setTimeout(() => { feedback.textContent = ''; }, 2200);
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

const dialog = root.querySelector('dialog');
if (dialog) {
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
    const topics = [...results.children];
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      const words = query.split(/\s+/);
      const matches = topics.filter(link => words.every(word => link.lastElementChild.textContent.includes(word)));
      status.textContent = !query ? 'Browse sections' : matches.length
        ? `${matches.length} ${matches.length === 1 ? 'result' : 'results'}`
        : 'No results. Try a different word or an API name.';
      results.replaceChildren(...matches);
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
