// A search result opens the cited revision or message in the existing viewer.
export function discovery({ api, element: el, button, dialog, field, input, currentProfile, loadMemory, openFile, refreshList, dateLong }) {
  const reviewButton = document.querySelector('#review-links');
  const hint = text => el('p', { class: 'muted' }, text);
  const endpoint = () => '/profiles/' + currentProfile().id;
  let generation = 0;
  let timer;
  function clear() {
    generation++;
    clearTimeout(timer);
    reviewButton.textContent = 'Review links';
  }
  function search(prefill) {
    const root = endpoint();
    const query = input('query', prefill, { type: 'search', maxlength: 200, autocomplete: 'off' });
    const panel = el('div', { class: 'discovery-list', 'aria-live': 'polite' });
    dialog({ title: 'Search ' + currentProfile().name, controls: [field('Memories, files and messages', query), panel] });
    let request = 0;
    async function run() {
      const value = query.value.trim();
      const ticket = ++request;
      if (!value) return panel.replaceChildren(hint('Enter a word, name or phrase.'));
      panel.replaceChildren(hint('Searching…'));
      try {
        const { results } = await api(root + '/search?limit=20&query=' + encodeURIComponent(value));
        if (ticket !== request || !panel.isConnected) return;
        panel.replaceChildren(...results.map(row => {
          const info = [row.kind, row.version && 'v' + row.version, row.location, row.status].filter(Boolean).join(' · ');
          return el('button', { type: 'button', class: 'discovery-hit', click: () => {
            if (row.kind === 'Memory') return void loadMemory(row.id);
            openFile({ ...row, query: value });
          } }, el('small', {}, info), el('strong', {}, row.title), el('span', {}, row.excerpt));
        }));
        if (!results.length) panel.append(hint('No matches in this profile.'));
        if (results.length === 20) panel.append(hint('Showing the top 20 matches. Refine your search for more.'));
      } catch (error) {
        if (ticket === request) panel.replaceChildren(hint(error.message));
      }
    }
    query.addEventListener('input', () => {
      request++;
      clearTimeout(timer);
      timer = setTimeout(() => { if (panel.isConnected) void run(); }, 300);
    });
    query.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); clearTimeout(timer); void run(); }
    });
    void run();
  }
  const hiddenKey = () => 'memrize-reviewed-' + currentProfile().id;
  function dismissed() {
    try { return new Set(JSON.parse(localStorage.getItem(hiddenKey()) || '[]')); } catch { return new Set(); }
  }
  async function check(panel, offset = 0) {
    const request = ++generation;
    const root = endpoint();
    const hide = dismissed();
    try {
      const { proposals, examined, more, next } = await api(root + '/review?offset=' + offset);
      if (request !== generation) return;
      const items = proposals.filter(row => !hide.has(row.key));
      reviewButton.textContent = next || offset ? 'Review links (more)' : items.length ? 'Review links (' + items.length + ')' : 'Review links';
      if (!panel?.isConnected) return;
      panel.replaceChildren(hint('Checked ' + examined + (more ? ' most recently updated memories.' : ' memories.')));
      if (!items.length) panel.append(hint(next || offset ? 'No suggestions left on this page.' : 'No suggestions to review.'));
      if (offset) panel.append(button('Previous suggestions', () => check(panel, Math.max(0, offset - 80))));
      const open = row => el('button', { type: 'button', class: 'discovery-hit', click: () => loadMemory(row.id) },
        el('small', {}, dateLong(row.updatedAt)), el('strong', {}, row.title), el('span', {}, row.preview));
      for (const item of items) {
        const actions = el('div', { class: 'review-actions' });
        const error = el('div', { role: 'alert' });
        async function apply(action) {
          for (const control of actions.children) control.disabled = true;
          try {
            if (action === 'dismiss') {
              hide.add(item.key);
              localStorage.setItem(hiddenKey(), JSON.stringify([...hide].slice(-500)));
            } else {
              await api(root + '/review', 'POST', { key: item.key, action, from: item.from.id, to: item.to?.id });
              if (request === generation) void refreshList();
            }
            if (request === generation) await check(panel, offset);
          } catch (reason) {
            error.textContent = reason.message;
            for (const control of actions.children) control.disabled = false;
          }
        }
        if (item.to) {
          actions.append(button('Link as related', () => apply('related_to')));
          if (item.conflict) {
            actions.append(button('Flag conflict', () => apply('contradicts')),
              button('Replace older fact', () => apply('supersedes')));
          }
        } else actions.append(button('Archive expired fact', () => apply('archive')));
        actions.append(button('Dismiss', () => apply('dismiss'), 'text-button'));
        panel.append(el('section', { class: 'review-pair' }, el('strong', {}, item.reason),
          open(item.from), ...(item.to ? [open(item.to)] : []), actions, error));
      }
      if (next) panel.append(button('More suggestions', () => check(panel, next)));
      if (hide.size) panel.append(button('Show dismissed suggestions', () => {
        localStorage.removeItem(hiddenKey());
        void check(panel);
      }, 'text-button'));
    } catch (error) {
      if (request === generation && panel) panel.replaceChildren(hint(error.message));
    }
  }
  function review() {
    const panel = el('div', { class: 'discovery-list', 'aria-live': 'polite' }, hint('Finding suggestions…'));
    dialog({ title: 'Review links and stale facts', description: 'Open a memory to check the full text. Replacing a fact keeps the older one for historical searches. Dismissals stay on this device.', controls: [panel] });
    void check(panel);
  }
  return { search, review, check, clear };
}
