import { reviewIndex, usageSummary } from './review-index.js';
import { sameCaption } from './memory-text.js';

// A search result opens the cited revision or message in the existing viewer.
export function discovery({ api, element: el, button, dialog, field, input, currentProfile, loadMemory, openFile, refreshList, dateLong }) {
  const reviewButton = document.querySelector('#review-links');
  const reviewMenu = document.querySelector('#review-menu summary');
  const hint = text => el('p', { class: 'muted' }, text);
  const count = (n, noun, plural = noun + 's') => n + ' ' + (n === 1 ? noun : plural);
  const endpoint = () => '/profiles/' + currentProfile().id;
  let generation = 0;
  let timer;
  function clear() {
    generation++;
    clearTimeout(timer);
    reviewButton.textContent = 'Review links';
    reviewMenu.textContent = 'Review';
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
  function badge(count, more) {
    reviewButton.textContent = more ? 'Review links (more)' : count ? 'Review links (' + count + ')' : 'Review links';
    reviewMenu.textContent = more ? 'Review (+)' : count ? 'Review (' + count + ')' : 'Review';
  }
  async function check() {
    const request = ++generation;
    try {
      const { proposals, more, next } = await api(endpoint() + '/review?quick=1');
      if (request !== generation) return;
      const hidden = dismissed();
      badge(proposals.filter(item => !hidden.has(item.key)).length, more || next);
    } catch { /* Opening the dialog will retry and report errors. */ }
  }

  function review(health = false) {
    const panel = el('div', { class: 'discovery-list', 'aria-live': 'polite' });
    const root = endpoint();
    const heading = health ? 'Memory health' : 'Review links and stale facts';
    dialog({ title: heading, description: currentProfile().name, controls: [panel] });
    const active = () => panel.isConnected && endpoint() === root;
    async function scan(view = health ? 'summary' : 'all', offset = 0) {
      const request = ++generation;
      const hide = dismissed();
      const index = reviewIndex(hide);
      const current = () => request === generation && active();
      const progress = hint('Checking this profile…');
      panel.replaceChildren(progress);
      let cursor, examined = 0;
      try {
        do {
          const page = await api(root + '/review?scan=1' + (cursor ? '&after=' + cursor : ''));
          if (!current()) return;
          page.items.forEach(index.add);
          examined += page.items.length;
          progress.textContent = 'Checked ' + count(examined, 'memory', 'memories') + '…';
          cursor = page.next;
        } while (cursor);
        const { notes, proposals, limited } = index.results();
        badge(proposals.length, limited);
        const [history, access] = health ? await Promise.all([
          api(root + '/read-history').catch(() => null), api(root + '/agent-access').catch(() => null),
        ]) : [];
        if (!current()) return;
        const labels = new Map(access?.connections.map(row => [row.id, row.label]));
        const usage = usageSummary(notes, history?.events ?? []);
        const flagged = usage.current.filter(row => row.status === 'conflicting');
        const sections = [
          ['all', 'All suggestions', proposals],
          ['duplicate', 'Duplicate text', proposals.filter(item => item.category === 'duplicate')],
          ['conflict', 'Possible conflicts', proposals.filter(item => item.conflict)],
          ['flagged', 'Flagged conflicts', flagged],
          ['expired', 'Past dates', proposals.filter(item => item.category === 'expired')],
          ['temporary', 'Temporary or unclear', proposals.filter(item => item.category === 'temporary')],
          ['related', 'Related memories', proposals.filter(item => item.category === 'related')],
          ['activity', 'Agent activity', history?.events ?? []],
          ['used', 'Opened or returned', usage.used],
          ['unopened', 'No recorded opens', usage.unopened],
          ['unseen', 'No opens or results', usage.unseen],
        ];
        const open = (row, caption = dateLong(row.updatedAt)) => el('button',
          { type: 'button', class: 'discovery-hit', click: () => loadMemory(row.id) },
          el('small', {}, caption), el('strong', {}, row.title),
          ...(sameCaption(row.title, row.preview) ? [] : [el('span', {}, row.preview)]));
        function summary() {
          panel.replaceChildren(el('div', { class: 'health-heading' },
            el('strong', {}, count(notes.size, 'memory', 'memories') + ' · ' + usage.current.length + ' current'),
            button('Refresh', () => scan(), 'text-button')));
          const categories = (items, empty) => {
            const tiles = items.filter(([, , rows]) => rows.length).map(([key, label, rows]) =>
              el('button', { type: 'button', class: 'health-count', click: () => show(key) },
                el('span', {}, label), el('strong', {}, String(rows.length))));
            if (tiles.length) panel.append(el('div', { class: 'health-grid' }, ...tiles));
            else if (empty) panel.append(hint(empty));
          };
          const activityStart = sections.findIndex(([key]) => key === 'activity');
          categories(sections.slice(0, activityStart), 'No suggestions or flagged conflicts to review.');
          if (limited) panel.append(hint('Showing up to 500 suggestions per category. Resolve or dismiss some to see more.'));
          if (hide.size) panel.append(button('Show dismissed suggestions', () => {
            localStorage.removeItem(hiddenKey());
            void scan();
          }, 'text-button'));
          panel.append(el('strong', { class: 'health-heading' }, 'Recent agent use'));
          if (history) {
            const opens = history.events.filter(row => row.memoryId).length;
            const contexts = history.events.filter(row => row.delivery === 'context').length;
            const oldest = history.events.at(-1);
            panel.append(hint(oldest ? count(opens, 'open') + ' · ' + count(contexts, 'context request') + ' · ' +
              count(history.events.length - opens - contexts, 'result list') + ' since ' + dateLong(oldest.at)
              : 'No agent activity recorded for this profile yet.'));
            categories(sections.slice(activityStart));
            panel.append(el('details', { class: 'detail-help' }, el('summary', {}, 'How activity is counted'),
              hint('Counts cover the last ' + history.limit + ' recorded requests. Previews show snippets. Context includes full notes. An open fetches one note by ID. Older result lists may include both previews and full notes.')));
          } else panel.append(hint('Could not load recent agent activity.'));
          panel.closest('dialog').scrollTop = 0;
        }
        function activity(event) {
          const label = labels.get(event.connectionId) ?? 'Connection ' + event.connectionId.slice(0, 8);
          const stamp = label + ' · ' + dateLong(event.at);
          const revision = id => event.versions?.[id] ? ' · revision ' + event.versions[id] : '';
          if (event.memoryId) {
            const row = notes.get(event.memoryId);
            return row ? open(row, stamp + ' · Opened' + revision(row.id)) : hint(stamp + ' · Opened a removed memory');
          }
          const kind = event.delivery === 'context' ? 'full note in context' : event.delivery === 'preview' ? 'preview' : 'memory result';
          const list = el('details', { class: 'review-pair' },
            el('summary', {}, stamp + ' · ' + count(event.matches.length, kind,
              event.delivery === 'context' ? 'full notes in context' : kind + 's')));
          for (const id of event.matches) {
            const row = notes.get(id);
            list.append(row ? open(row, 'Returned' + revision(id) + ' · Current text') : hint('Removed memory'));
          }
          return list;
        }
        function pair(item, key, start) {
          const actions = el('div', { class: 'review-actions' });
          const error = el('div', { role: 'alert' });
          async function apply(action) {
            for (const control of actions.children) control.disabled = true;
            try {
              if (action === 'dismiss') {
                hide.add(item.key);
                localStorage.setItem(hiddenKey(), JSON.stringify([...hide].slice(-500)));
                if (!limited) {
                  for (const [, , rows] of sections) {
                    const position = rows.indexOf(item);
                    if (position >= 0) rows.splice(position, 1);
                  }
                  return show(key, start);
                }
              } else {
                await api(root + '/review', 'POST', { key: item.key, action, from: item.from.id, to: item.to?.id });
                if (request === generation) void refreshList();
              }
              if (current()) await scan(key, start);
            } catch (reason) {
              error.textContent = reason.message;
              for (const control of actions.children) control.disabled = false;
            }
          }
          if (item.to) {
            actions.append(button('Link as related', () => apply('related_to')));
            if (item.conflict) actions.append(button('Flag conflict', () => apply('contradicts')));
            if (item.conflict || item.category === 'duplicate') actions.append(button('Replace older memory', () => apply('supersedes')));
          } else actions.append(button(item.category === 'expired' ? 'Archive expired fact' : 'Archive memory', () => apply('archive')));
          actions.append(button('Dismiss', () => apply('dismiss'), 'text-button'));
          return el('section', { class: 'review-pair' }, el('strong', {}, item.reason),
            open(item.from), ...(item.to ? [open(item.to)] : []), actions, error);
        }
        function show(key, start = 0) {
          if (key === 'summary') return summary();
          const [, label, rows] = sections.find(([name]) => name === key);
          const end = Math.min(rows.length, start + 16);
          if (start && start >= rows.length) return show(key, Math.max(0, start - 16));
          panel.replaceChildren();
          if (health) panel.append(button('Back to memory health', summary, 'text-button'));
          panel.append(el('strong', {}, rows.length ? label + ' · ' + rows.length : 'Nothing left to review.'),
            hint('Checked ' + count(examined, 'memory', 'memories') + ' in this profile.'));
          if (key === 'activity') panel.append(hint('Revisions identify what the agent received. Open a note to see its current text.'));
          const suggestions = ['all', 'duplicate', 'conflict', 'expired', 'temporary', 'related'].includes(key);
          if (suggestions) {
            if (rows.length) panel.append(hint(key === 'temporary'
              ? 'Open each note to check its context. You can restore archived memories by marking them active. Dismissals stay on this device.'
              : 'Check the full text before acting. Replacing keeps the older memory for historical searches. Dismissals stay on this device.'));
            if (limited) panel.append(hint('Up to 500 suggestions per category. Resolve or dismiss some to see more.'));
            if (hide.size) panel.append(button('Show dismissed suggestions', () => {
              localStorage.removeItem(hiddenKey());
              void scan(key);
            }, 'text-button'));
          }
          if (start) panel.append(button('Previous', () => show(key, start - 16)));
          for (const row of rows.slice(start, end)) {
            if (suggestions) panel.append(pair(row, key, start));
            else if (key === 'activity') panel.append(activity(row));
            else panel.append(open(row, key === 'flagged' ? 'Flagged conflict' :
              count(usage.opened.get(row.id) ?? 0, 'open') + ' · ' + (usage.inContext.get(row.id) ?? 0) + ' in context · ' +
              count((usage.returned.get(row.id) ?? 0) - (usage.inContext.get(row.id) ?? 0), 'other result')));
          }
          if (end < rows.length) panel.append(button('Next', () => show(key, end)));
          panel.closest('dialog').scrollTop = 0;
        }
        show(view, offset);
      } catch (error) {
        if (current()) panel.replaceChildren(hint(error.message), button('Try again', () => scan(view, offset)));
      }
    }
    void scan();
  }
  return { search, review, check, clear };
}
