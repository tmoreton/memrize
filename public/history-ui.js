import { applyHistory, planHistory, readHistoryFiles } from './history-plan.js';
import { relationshipLabel } from './memory-graph.js';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const when = at => Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? date.format(at) : '';
const meta = (...values) => values.filter(Boolean).join(' · ');
const modes = [['memories', 'Memories only'], ['conversations', 'Memories and conversations'],
  ['files', 'Memories, conversations and files']];
const count = (n, singular, plural = singular + 's') => n + ' ' + (n === 1 ? singular : plural);
const summary = ({ notes, messages, files, links }) => [
  count(notes, 'memory', 'memories'), count(messages, 'message'), count(files, 'file'), count(links, 'link'),
].join(' · ');

// History stays in this dialog until the user approves the selection. The
// command examples use literal placeholders, never values from an export.
export function historyDialog({ profile, api, element: el, button, dialog, field, copyField, refresh, filesEnabled, hosted }) {
  const hint = text => el('p', { class: 'muted' }, text);
  const group = (...children) => el('div', { class: 'history-group' }, ...children);
  const picker = (id, choices) => el('select', { id }, ...choices.map(([value, label]) => el('option', { value }, label)));
  const enabled = typeof filesEnabled === 'function' ? filesEnabled() : filesEnabled;
  const choices = enabled ? modes : modes.slice(0, 1);
  const pane = el('fieldset', { class: 'history-frame' });
  const importing = group();
  const sync = group();
  const importButton = button('Import history', () => switchPane(false));
  const syncButton = button('Continuous sync', () => switchPane(true));
  const status = el('p', { id: 'history-status', role: 'status' });
  const limits = hint('Each profile allows 100 conversations and 2 MiB of messages. Large imports can stop partway. Use Sources to select a smaller set.');
  limits.hidden = true;
  const progress = el('progress', { 'aria-label': 'Import progress', hidden: '' });
  const apply = button('Import selected', save, 'primary', { id: 'history-apply', hidden: '' });
  const mode = picker('history-mode', choices);
  const input = el('input', { type: 'file', multiple: '', id: 'history-input' });
  const drop = group(field('History files', input), hint('Drop exports and any matching attachments here, or choose them together. Up to 128 MiB expanded and 3 MiB per attachment.'));
  drop.classList.add('history-drop');
  const formats = group(
    hint('Claude and ChatGPT · ZIP or JSON exports'),
    hint('Claude Code and Codex · JSONL sessions'),
    hint('Project notes · AGENTS.md, CLAUDE.md or MEMORY.md'),
  );
  const selection = group(drop, formats, field('Import scope', mode));
  const preview = group();
  function compact(n) {
    selection.classList.toggle('history-line', Boolean(n));
    drop.querySelector('label').textContent = n ? count(n, 'input file') : 'History files';
    drop.querySelector('p').hidden = formats.hidden = intro.hidden = Boolean(n);
  }
  const intro = hint('Review the suggestions on this device. Only the items you approve will be sent to this profile.');
  const counts = el('p', { class: 'history-counts', 'aria-live': 'polite' });
  let plan, review, closed = false;
  const active = () => !closed && pane.isConnected && pane.closest('dialog')?.open;
  function switchPane(watch) {
    importing.hidden = watch;
    sync.hidden = !watch;
    importButton.setAttribute('aria-pressed', !watch);
    syncButton.setAttribute('aria-pressed', watch);
    counts.hidden = apply.hidden = watch || !plan;
    status.hidden = watch;
    limits.hidden = watch || !plan || plan.mode === 'memories';
    if (watch && !sync.children.length) syncSettings();
  }
  function syncSettings() {
    const source = picker('history-source', [['claude', 'Claude Code'], ['codex', 'Codex'], ['both', 'Both']]);
    const depth = picker('history-depth', choices);
    const existing = el('input', { type: 'checkbox' });
    const instructions = group();
    const commands = () => {
      const paths = [];
      if (source.value !== 'codex') paths.push('--source "$HOME/.claude/projects"');
      if (source.value !== 'claude') paths.push('--source "$HOME/.codex/sessions"');
      const cmd = ['node scripts/history-sync.mjs', '--connection /path/to/private.json', '--project /path/to/project',
        ...paths, '--mode ' + depth.value, ...(depth.value === 'files' ? ['--files docs'] : []),
        ...(existing.checked ? ['--include-existing'] : [])].join(' ');
      instructions.replaceChildren(
        hint('Replace both paths and check your session folders. ' +
          (depth.value === 'files' ? 'Replace docs with the approved folder for referenced TXT, MD and CSV files up to 64 KiB. ' : '') +
          (depth.value === 'memories' ? '' : 'Enable Files → Access & retention. This grants access to all files and conversations in this profile.')),
        copyField('Preview in Terminal', cmd, true),
        copyField('Start continuous sync', cmd + ' --apply --watch', true),
        hint('The helper sends eligible updates automatically while running. To avoid duplicates, turn off project chat capture for the same sessions. Stop sync with Ctrl+C or revoke the connection.'),
      );
    };
    sync.append(
      el('strong', {}, 'Run a helper on your computer'),
      hint('In Agent connections, create a private connection file with Read and add access for ' + profile.name + '. ' +
        (hosted ? 'Use Background service for automatic renewal. ' : '') + 'Keep this file outside your project.'),
      el('p', { class: 'muted' }, 'Use Node.js 22.13 or newer. Run these commands from your extracted ',
        el('a', { href: hosted ? '/download/memeriz.zip' : 'https://memrize.ai/download/memeriz.zip' }, 'Memrize source download'), '.'),
      el('div', { class: 'history-line' }, field('Agent', source), field('Sync scope', depth)),
      el('label', { class: 'history-check' }, existing, 'Also sync existing history'),
      instructions,
    );
    sync.addEventListener('change', commands);
    commands();
  }
  async function read(files) {
    if (pane.disabled || !files.length) return;
    pane.disabled = true;
    counts.hidden = apply.hidden = true;
    counts.textContent = '';
    preview.replaceChildren();
    plan = review = null;
    limits.hidden = true;
    status.textContent = 'Reading files on this device…';
    try {
      const threads = await readHistoryFiles(Array.from(files));
      if (!active()) return;
      if (!threads.length) throw new Error('No supported history found. Choose another export.');
      plan = planHistory(threads, mode.value);
      review = buildReview(plan, preview);
      review();
      compact(files.length);
      status.textContent = '';
      counts.hidden = apply.hidden = false;
      apply.textContent = 'Import selected';
    } catch (error) {
      plan = review = null;
      compact(0);
      status.textContent = error.message;
    } finally {
      pane.disabled = false;
      input.value = '';
    }
  }
  input.addEventListener('change', () => read(input.files));
  drop.addEventListener('dragover', event => { event.preventDefault(); drop.dataset.drag = ''; });
  drop.addEventListener('dragleave', () => delete drop.dataset.drag);
  drop.addEventListener('drop', event => {
    event.preventDefault();
    delete drop.dataset.drag;
    void read(event.dataTransfer.files);
  });
  mode.addEventListener('change', () => {
    if (!plan) return;
    plan.mode = mode.value;
    review();
  });

  function buildReview(data, panel) {
    const { threads, notes, links } = data;
    const messages = [], files = [];
    const sourceNumbers = new Map(threads.map((thread, i) => [thread, i + 1]));
    for (const thread of threads) {
      for (const message of thread.messages) {
        messages.push({ item: message, thread });
        for (const file of message.files) files.push({ item: file, message, thread });
      }
    }
    const rows = {
      thread: threads.map(item => ({ item })),
      note: notes.map(item => ({ item, thread: threads[item.thread] })),
      message: messages, file: files,
      link: links.map(item => ({ item })),
    };
    const labels = { thread: 'Sources', note: 'Memories', message: 'Messages', file: 'Files', link: 'Links' };
    const guidance = {
      thread: 'Clear a source to exclude its memories, messages and files.',
      note: 'Check the suggestions before saving. Sensitive or uncertain memories start unchecked.',
      message: 'Review private details before importing. Files can store up to 100 conversations and 2 MiB of messages per profile.',
      file: 'Approve individual files linked to selected messages. Choose missing attachments together with your export by matching filename.',
      link: 'Each link needs your approval and both memories selected. A replacement moves the older memory to historical recall.',
    };
    let tab = 'note', page = 0;
    const tabs = el('div', { class: 'history-tabs', role: 'group', 'aria-label': 'Review import' });
    const buttons = {};
    const guide = hint('');
    const search = el('input', { type: 'search', placeholder: 'Filter preview', 'aria-label': 'Filter preview', autocomplete: 'off' });
    const all = button('Select unflagged', () => setSelection(true), 'text-button');
    const none = button('Clear', () => setSelection(false), 'text-button');
    const list = el('div', { class: 'history-list' });
    const filterHint = hint('Filtering changes the preview. Checked items outside the filter will also be imported.');
    const pages = el('div', { class: 'history-pages' });
    const selectedNote = index => notes[index].selected && threads[notes[index].thread].selected;
    function restriction({ item, message, thread }) {
      if (thread && !thread.selected) return 'Source excluded';
      if (message && !message.selected) return 'Message excluded';
      if (message && !item.available) return 'File unavailable';
      if (item.from != null && (!selectedNote(item.from) || !selectedNote(item.to))) return 'Select both memories first';
      return '';
    }
    function update() {
      const total = {};
      for (const [key, items] of Object.entries(rows)) {
        let checked = 0;
        for (const row of items) {
          if (!row.item.selected) continue;
          if (!restriction(row)) checked++;
          else if (key === 'link' || key === 'file') row.item.selected = false;
        }
        total[key] = buttons[key].hidden ? 0 : checked;
        buttons[key].textContent = labels[key] + ' ' + checked + '/' + items.length;
      }
      counts.textContent = summary({ notes: total.note, messages: total.message, files: total.file, links: total.link });
      apply.disabled = !total.note && !total.message;
    }
    function description({ item, thread, message }) {
      if (tab === 'link') {
        const from = notes[item.from], to = notes[item.to];
        return [relationshipLabel(item, item.from), from.body + '\n→ ' + to.body];
      }
      const origin = thread ?? item;
      const title = origin.sensitive ? 'Sensitive source' : origin.title;
      const by = meta(origin.provider + ' #' + sourceNumbers.get(origin), title);
      if (tab === 'thread') return [meta(origin.provider + ' #' + sourceNumbers.get(origin), count(item.messages.length, 'message'), when(item.messages[0]?.at)), item.title];
      if (tab === 'note') return [meta(item.category, thread.messages[item.message].role === 'assistant' && 'Assistant', when(thread.messages[item.message].at), by), item.body];
      if (tab === 'message') return [meta(item.role === 'user' ? 'User' : 'Assistant', when(item.at), by), item.text];
      const size = item.available && Math.ceil(item.size / 1024) + ' KiB';
      const excerpt = item.text?.slice(0, 16000) || (item.available ? 'No text preview available.' : '');
      const clipped = item.text?.length > 16000 ? '\n… Preview limited to 16,000 characters' : '';
      return [meta(item.role, size, when(message.at), by), [item.name, excerpt].filter(Boolean).join('\n') + clipped];
    }
    function display(row, i) {
      const { item } = row;
      const [caption, body] = description(row);
      const reason = restriction(row);
      const check = el('input', { type: 'checkbox', name: tab });
      check.disabled = Boolean(reason);
      check.checked = item.selected && !reason;
      check.addEventListener('change', () => { item.selected = check.checked; update(); });
      const flag = item.sensitive ? 'Sensitive' : item.review ? 'Review' : '';
      const label = el('label', { class: 'history-check' }, check, el('span', {},
        ...(flag ? [el('strong', { class: 'history-flag' }, flag)] : []), meta(reason, caption)));
      const text = el('div', { id: 'history-row-' + i, class: 'history-text', dir: 'auto' });
      check.setAttribute('aria-describedby', text.id);
      if (item.sensitive || body.length > 320) {
        text.append(el('details', {}, el('summary', {}, item.sensitive ? 'Show flagged content' : body.slice(0, 210) + '…'),
          el('p', {}, body)));
      } else text.textContent = body;
      return el('div', { class: 'history-item' }, label, text);
    }
    function matches() {
      const term = search.value.trim().toLowerCase();
      return term ? rows[tab].filter(row => description(row).some(value => value.toLowerCase().includes(term))) : rows[tab];
    }
    function setSelection(on) {
      for (const row of matches()) {
        const { item } = row;
        if (!on || (!item.sensitive && !item.review && !restriction(row))) item.selected = on;
      }
      render();
    }
    function render() {
      const filtered = matches(), end = Math.ceil(filtered.length / 30);
      filterHint.hidden = !search.value.trim();
      none.textContent = filterHint.hidden ? 'Clear' : 'Clear matching';
      update();
      list.replaceChildren(...filtered.slice(page * 30, (page + 1) * 30).map(display));
      if (!filtered.length) list.append(hint(search.value ? 'No matching items.' :
        tab === 'note' ? 'No memories suggested.' + (enabled ? ' Choose a mode with conversations to save messages.' : '') : 'No items here.'));
      list.scrollTop = 0;
      pages.replaceChildren();
      if (end > 1) {
        const prev = button('Previous', () => { page--; render(); });
        const next = button('Next', () => { page++; render(); });
        prev.disabled = !page;
        next.disabled = page + 1 >= end;
        pages.append(prev, hint((page + 1) + ' of ' + end), next);
      }
    }
    function choose(key) {
      tab = key;
      for (const [name, control] of Object.entries(buttons)) control.setAttribute('aria-pressed', name === tab);
      guide.textContent = guidance[tab] + (tab === 'note' && data.mode !== 'memories'
        ? ' Review Messages separately. Unflagged messages start selected even if you clear a memory.' : '');
      all.hidden = ['link', 'file'].includes(tab);
      search.value = '';
      page = 0;
      render();
    }
    for (const [key, label] of Object.entries(labels)) {
      buttons[key] = button(label, () => choose(key), 'text-button');
      tabs.append(buttons[key]);
    }
    search.addEventListener('input', () => { page = 0; render(); });
    panel.replaceChildren(tabs, guide, el('div', { class: 'history-filter' }, search, all, none), filterHint, list, pages);
    return () => {
      limits.hidden = data.mode === 'memories';
      buttons.message.hidden = data.mode === 'memories';
      buttons.file.hidden = data.mode !== 'files';
      buttons.link.hidden = !links.length;
      choose(notes.length || buttons.message.hidden ? 'note' : 'message');
    };
  }

  async function save() {
    if (!active() || pane.disabled || !plan || apply.disabled) return;
    pane.disabled = apply.disabled = true;
    progress.hidden = false;
    progress.removeAttribute('value');
    status.textContent = 'Preparing import…';
    status.scrollIntoView({ block: 'nearest' });
    try {
      const result = await applyHistory(plan, payload => api('/profiles/' + profile.id + '/history-import', 'POST', payload),
        { active, progress: ({ done, total }) => {
          if (!active()) return;
          progress.max = total;
          progress.value = done;
          status.textContent = 'Importing ' + done + ' of ' + total + '…';
        } });
      if (!active()) return;
      status.textContent = 'Imported into ' + profile.name + ' · ' + summary(result) + ' · ' + result.skipped + ' skipped';
      preview.replaceChildren();
      compact(0);
      counts.hidden = apply.hidden = true;
      plan = review = null;
    } catch (error) {
      if (!active()) return;
      status.textContent = error.message + ' Retry to continue. Previously imported items will be skipped.';
      apply.textContent = 'Retry import';
      status.scrollIntoView({ block: 'nearest' });
    } finally {
      progress.hidden = true;
      pane.disabled = apply.disabled = false;
      await refresh();
    }
  }

  importing.append(intro, selection, preview);
  pane.append(el('div', { class: 'history-switch', role: 'group', 'aria-label': 'History tools' }, importButton, syncButton), importing, sync);
  switchPane(false);
  dialog({ title: 'AI history', description: 'Destination · ' + profile.name, controls: [pane, limits, progress, status], extra: [counts, apply] });
  return () => { closed = true; };
}
