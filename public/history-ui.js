import { applyHistory, planHistory, readHistoryFiles } from './history-plan.js';
import { automaticHistoryTitle, historyTitle, sensitive } from './history-read.js';
import { compareHistory } from './history-review.js';
import { relationshipLabel } from './memory-graph.js';
import { titleFromBody } from './memory-text.js';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const when = at => Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? date.format(at) : '';
const meta = (...values) => values.filter(Boolean).join(' · ');
const modes = [['memories', 'Memories only'], ['conversations', 'Memories and conversations'],
  ['files', 'Memories, conversations and files']];
const syncModes = [...modes, ['inbox', 'Temporary organizer inbox']];
const count = (n, singular, plural = singular + 's') => n + ' ' + (n === 1 ? singular : plural);
const summary = ({ notes, messages, files, links, merged, reused }) => [
  count(notes, 'memory', 'memories'), merged && count(merged, 'merge'), reused && reused + ' reused',
  messages && count(messages, 'message'), files && count(files, 'file'), links && count(links, 'link'),
].filter(Boolean).join(' · ');
const kinds = ['Note', 'Fact', 'Preference', 'Workflow'];
const normalize = text => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const compareTo = note => note.merge || note.duplicate || note.conflict || note.similar;
const sourceMessage = (data, note) => data.threads[note.thread].messages[note.message];
const needsReview = note => note.review || note.model || note.redacted || note.context ||
  note.conflict || note.similar || note.merge || note.edited;

// Never interpolate profile names, credentials or text from history into shell commands.
export function historyCommands(agent, mode, includeExisting) {
  if (!['claude', 'codex', 'both'].includes(agent) || !syncModes.some(([value]) => mode === value)) {
    throw new Error('Choose a supported agent and sync scope.');
  }
  const sources = [];
  if (agent !== 'codex') sources.push('--source "$HOME/.claude/projects"');
  if (agent !== 'claude') sources.push('--source "$HOME/.codex/sessions"');
  const base = ['node scripts/history-sync.mjs', '--project "/path/to/project"', ...sources].join(' ');
  const preview = [base, '--connection "/path/to/private.json"', '--mode ' + mode,
    mode === 'files' && '--files docs', includeExisting && '--include-existing'].filter(Boolean).join(' ');
  return {
    preview,
    watch: preview + ' --apply --watch',
    review: base + ' --review "/absolute/private/review.json"',
  };
}

function clearApprovals(data, note, merge) {
  for (const link of data.links) {
    if (data.notes[link.from] === note || data.notes[link.to] === note || merge && link.existing?.id === merge.id) link.selected = false;
  }
}

// Build all queues from the same objects the importer will use. Existing
// profile records stay in memory and never become imported source messages.
export function reviewQueues(data) {
  const conflicts = new Set();
  for (const link of data.links) {
    if (link.type !== 'contradicts' && link.type !== 'supersedes') continue;
    conflicts.add(data.notes[link.from]);
    if (!link.existing) conflicts.add(data.notes[link.to]);
  }
  const queues = [
    ['all', 'All suggestions', () => true],
    ['review', 'Needs review', n => !n.sensitive && !n.duplicate && (data.bundle || needsReview(n) || conflicts.has(n))],
    ['duplicate', 'Duplicates', n => n.duplicate || n.similar || n.merge],
    ['conflict', 'Conflicts', n => n.conflict || conflicts.has(n)],
    ['privacy', 'Redacted', n => n.redacted],
    ['model', 'Local AI', n => n.model],
    ['context', 'From context', n => n.context],
    ['edited', 'Edited', n => n.edited],
  ];
  return queues.map(([key, label, test]) => ({ key, label, test, total: data.notes.filter(test).length }));
}

// Edits and merges are staged until Import selected. Changing either end
// invalidates approval of a suggested relationship.
export function stageEdit(data, note, text, kind, records, merge) {
  const body = text.normalize('NFC').trim();
  if (!body || body.length > 4000 || !kinds.includes(kind)) throw new Error('Enter a memory of up to 4,000 characters.');
  const title = automaticHistoryTitle(merge) ? historyTitle(body) : merge.title;
  if (note.sensitive || sensitive(body) || sensitive(title)) throw new Error('Remove sensitive details before selecting this memory.');
  const key = normalize(body);
  if (data.notes.some(n => n !== note && !n.sensitive && normalize(n.body) === key)) {
    throw new Error('Another suggestion has this text. Select that memory instead.');
  }
  if (records.some(record => normalize(record.body) === key)) throw new Error('This text is already saved in the profile.');
  if (note.committed || merge && (!records.some(r => r.id === merge.id && r.version === merge.version) || !merge.version ||
      data.notes.some(n => n !== note && n.merge?.id === merge.id))) {
    throw new Error('This saved memory is unavailable or has another merge pending.');
  }
  Object.assign(note, { title, body, kind, merge, edited: true, selected: true, review: true });
  delete note.duplicate;
  delete note.similar;
  delete note.conflict;
  clearApprovals(data, note, merge);
}

// History stays in this dialog until the user approves the selection. The
// command examples use literal placeholders, never values from an export.
export function historyDialog({ profile, profileRecords, api, element: el, button, dialog, field, copyField, refresh, filesEnabled, hosted }) {
  const hint = text => el('p', { class: 'muted' }, text);
  const group = (...children) => el('div', { class: 'history-group' }, ...children);
  const details = (label, ...children) => el('details', { class: 'history-local' }, el('summary', {}, label), group(...children));
  const picker = (id, choices) => el('select', { id }, ...choices.map(([value, label]) => el('option', { value }, label)));
  const enabled = typeof filesEnabled === 'function' ? filesEnabled() : filesEnabled;
  const choices = enabled ? modes : modes.slice(0, 1);
  const pane = el('fieldset', { class: 'history-frame' });
  const importing = group();
  const sync = group();
  const importButton = button('Import history', () => switchPane(false));
  const syncButton = button('Continuous sync', () => switchPane(true));
  const status = el('p', { id: 'history-status', role: 'status' });
  const limits = hint('Profile limit of 100 conversations and 2 MiB of messages. Trim large imports in Sources to avoid a partial import.');
  limits.hidden = true;
  const progress = el('progress', { 'aria-label': 'Import progress', hidden: '' });
  const apply = button('Import selected', save, 'primary', { id: 'history-apply', hidden: '' });
  const mode = picker('history-mode', choices);
  const input = el('input', { type: 'file', multiple: '', id: 'history-input' });
  const drop = group(field('History files', input), hint('Drop a chat export, session log, project notes or a private review file here.'));
  drop.classList.add('history-drop');
  const formats = details('Supported files and limits',
    hint('Claude or ChatGPT exports (ZIP or JSON), Claude Code or Codex sessions (JSONL), Markdown or plain text. Choose review JSON by itself.'),
    hint('Up to 128 MiB after expansion.' + (enabled ? ' Choose matching attachments with the export, up to 3 MiB each.' : '')),
  );
  const scope = field('Import scope', mode);
  scope.hidden = !enabled;
  const selection = group(drop, scope, formats);
  const preview = group();
  function compact(n) {
    selection.classList.toggle('history-line', Boolean(n));
    drop.querySelector('label').textContent = n ? count(n, 'input file') : 'History files';
    drop.querySelector('p').hidden = formats.hidden = intro.hidden = Boolean(n);
    scope.hidden = !enabled || Boolean(n && plan?.bundle);
  }
  const intro = hint('Preview on this device. Only your selections go to ' + profile.name + ' when you import.');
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
    const depth = picker('history-depth', enabled ? syncModes : choices);
    const existing = el('input', { type: 'checkbox' });
    const instructions = group();
    const commands = () => {
      const { preview, watch, review } = historyCommands(source.value, depth.value, existing.checked);
      instructions.replaceChildren(
        ...(depth.value === 'inbox' ? [hint('Enable Organize in this profile first. The helper sends filtered user messages to the temporary inbox. It skips assistant replies, transcripts and attachments.')] : []),
        hint('Replace the project and connection paths. Check your session folders.' +
          (depth.value === 'files' ? ' Replace docs with your approved folder for TXT, MD and CSV files up to 64 KiB.' : '') +
          (depth.value === 'memories' ? '' : ' Enable Files → Access & retention for this connection. This grants access to every file and conversation in the profile.')),
        copyField('Preview in Terminal', preview, true),
        details('Start continuous sync',
          hint('Check the preview first. Use the same paths below. Disable project chat capture for these sessions to avoid duplicates.'),
          copyField('Start continuous sync', watch, true),
          hint('This sends eligible changes automatically. Stop with Ctrl+C or revoke the connection.')),
        details('Review offline or use a local model',
          hint('No connection needed. Choose a new private JSON path outside your project and session folders. Open the result in Import history.'),
          copyField('Local review', review, true),
          details('Optional AI suggestions',
            hint('Replace NAME with an installed Ollama model. Check each suggestion before importing.'),
            copyField('Local AI review', review + ' --model NAME --limit 64', true))),
      );
    };
    sync.append(
      el('p', { class: 'muted' }, 'The helper filters messages locally. Run it with Node.js 22.13+ from the extracted ',
        el('a', { href: hosted ? '/download/memeriz.zip' : 'https://memrize.ai/download/memeriz.zip' }, 'Memrize source download'), '.'),
      hint('In Agent connections, create a Read and add connection for ' + profile.name + '. ' +
        (hosted ? 'Choose Background service for automatic renewal. ' : '') + 'Save the private JSON outside your project.'),
      el('div', { class: 'history-line' }, field('Agent', source), ...(enabled ? [field('Sync scope', depth)] : [])),
      el('label', { class: 'history-check' }, existing, 'Also sync existing history'),
      instructions,
    );
    sync.addEventListener('change', commands);
    commands();
  }
  async function read(files) {
    if (pane.disabled || input.disabled || !files.length) return;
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
      plan = planHistory(threads, mode.value);
      status.textContent = 'Checking saved memories for duplicates and conflicts…';
      const records = plan.notes.length ? await profileRecords(profile, active) : [];
      if (!active()) return;
      compareHistory(plan, records);
      review = buildReview(plan, preview, records);
      review();
      compact(files.length);
      status.textContent = '';
      counts.hidden = apply.hidden = false;
      apply.textContent = 'Import selected';
      if (matchMedia('(max-width: 540px)').matches) preview.scrollIntoView({ block: 'start' });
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
    if (!plan || plan.bundle) return;
    plan.mode = mode.value;
    review();
  });

  function buildReview(data, panel, records) {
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
      note: notes.map(item => ({ item, thread: threads[item.thread] })),
      thread: threads.map(item => ({ item })), message: messages, file: files,
      link: links.map(item => ({ item })),
    };
    const labels = { note: 'Memories', thread: 'Sources', message: 'Messages', file: 'Files', link: 'Links' };
    const guidance = {
      thread: 'Uncheck a source to exclude everything from it.',
      note: data.bundle ? 'Select suggestions individually. This review contains no transcripts or files.'
        : 'Check each selection for accuracy and private details.',
      message: 'Uncheck private messages. Filters can miss sensitive content.',
      file: 'Select files individually. For missing files, reopen the export and matching attachments together.',
      link: 'Select both memories first. A contradiction flags both. A replacement moves the older memory to history.',
    };
    const reasons = Object.entries(data.analytics.reasons);
    const reasonsList = el('div', { class: 'history-reasons' });
    for (const [label, n] of reasons.sort((a, b) => b[1] - a[1])) {
      reasonsList.append(el('div', {}, el('span', {}, label), el('strong', {}, n.toLocaleString())));
    }
    const { eligible, withheld } = data.analytics;
    const totals = meta('Message checks', eligible.toLocaleString() + ' eligible', withheld.toLocaleString() + ' withheld');
    const metrics = reasons.length ? details(totals, reasonsList,
      hint('One message can match several checks. Flagged prompts and replies stay on this device. Review redactions individually.')) : hint(totals);
    metrics.classList.add('history-metrics');
    let tab = 'note', page = 0;
    const tabs = el('div', { class: 'history-tabs', role: 'group', 'aria-label': 'Review import' });
    const buttons = {};
    const guide = hint('');
    const search = el('input', { type: 'search', placeholder: 'Filter preview', 'aria-label': 'Filter preview', autocomplete: 'off' });
    const queue = picker('history-queue', []);
    queue.setAttribute('aria-label', 'Review queue');
    let queues;
    function refreshQueues() {
      const value = queue.value;
      queues = reviewQueues(data).filter(q => q.total || q.key === 'all');
      queue.replaceChildren(...queues.map(({ key, label, total }) => el('option', { value: key }, label + ' (' + total + ')')));
      queue.value = queues.some(q => q.key === value) ? value : 'all';
    }
    refreshQueues();
    const all = button('Select unflagged', () => setSelection(true), 'text-button');
    const none = button('Clear all', () => setSelection(false), 'text-button');
    const filter = el('div', { class: 'history-filter' }, queue, search, all, none);
    const list = el('div', { class: 'history-list' });
    const filterHint = hint('Checked items outside this filter are included.');
    const pages = el('div', { class: 'history-pages' });
    const selectedNote = index => notes[index].selected && !notes[index].sensitive && threads[notes[index].thread].selected;
    const staged = new Map(), originals = new Map();
    function restriction({ item, message, thread }) {
      if (thread && !thread.selected) return 'Source excluded';
      if (message && !message.selected) return 'Message excluded';
      if (message && !item.available) return 'File unavailable';
      if (item.sensitive && !(message && item.text == null && !sensitive(item.name))) return 'Withheld';
      if (item.from != null) {
        if (!selectedNote(item.from) || (!item.existing && !selectedNote(item.to))) return 'Select linked memories first';
        const target = item.existing || notes[item.to].merge || notes[item.to].duplicate;
        const origin = notes[item.from].merge || notes[item.from].duplicate;
        if (target?.id && target.id === origin?.id) return 'Same memory';
      }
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
      staged.clear();
      notes.forEach((n, i) => { if (n.merge && selectedNote(i)) staged.set(n.merge.id, n); });
      const merged = staged.size;
      const reused = notes.filter((n, i) => n.duplicate && selectedNote(i)).length;
      counts.textContent = meta(profile.name, summary({ notes: total.note - merged - reused, merged, reused,
        messages: total.message, files: total.file, links: total.link }));
      apply.disabled = total.note === reused && !total.message && !total.link;
    }
    function description({ item, thread, message }) {
      if (tab === 'link') {
        const from = notes[item.from];
        const to = item.existing ? staged.get(item.existing.id) || item.existing : notes[item.to];
        return [meta(relationshipLabel(item, item.from), item.existing && 'Saved memory'),
          item.sensitive || from.sensitive || to.sensitive ? 'Private content withheld' : from.body + '\n→ ' + to.body];
      }
      const origin = thread ?? item;
      const title = origin.sensitive ? 'Sensitive source' : origin.title;
      const by = data.bundle ? title : meta(origin.provider + ' #' + sourceNumbers.get(origin), title);
      if (tab === 'thread') return [meta(origin.provider + ' #' + sourceNumbers.get(origin),
        !data.bundle && count(item.messages.length, 'message'), when(item.messages[0]?.at)), title];
      if (tab === 'note') {
        const source = sourceMessage(data, item);
        const number = data.bundle ? source.key + 1 : item.message + 1;
        const heading = !item.sensitive && !item.duplicate && item.title !== titleFromBody(item.body) ? item.title : '';
        const caption = meta(item.category, item.model && 'Local AI', item.context && 'Context', item.redacted && 'Redacted',
          source.role === 'assistant' && 'Assistant', when(source.at), by, 'Message ' + number);
        return [caption, item.sensitive ? 'Private content withheld' : item.body, heading];
      }
      if (tab === 'message') return [meta(item.role === 'user' ? 'User' : 'Assistant', when(item.at), by),
        item.sensitive ? 'Private content withheld' : item.text];
      const size = item.available && Math.ceil(item.size / 1024) + ' KiB';
      const excerpt = item.text?.slice(0, 16000) || (item.available ? 'No text preview available.' : '');
      const clipped = item.text?.length > 16000 ? '\n… Preview limited to 16,000 characters' : '';
      const hidden = message.sensitive || origin.sensitive || item.sensitive && (item.text != null || sensitive(item.name));
      return [meta(item.role, size, when(message.at), by), hidden ? 'Private file withheld' : [item.name, excerpt].filter(Boolean).join('\n') + clipped];
    }
    const editor = group();
    editor.classList.add('history-editor');
    editor.hidden = true;
    function edit(note, merge, trigger) {
      const area = el('textarea', { autocomplete: 'off', spellcheck: 'false', dir: 'auto' });
      const type = picker('history-note-kind', kinds.map(value => [value, value]));
      const error = el('p', { role: 'alert' });
      const other = merge && !note.merge ? merge.body + '\n' : '';
      area.value = other + note.body;
      type.value = merge?.kind || note.kind;
      editor.replaceChildren(el('strong', {}, merge ? 'Merge with saved memory' : 'Edit suggestion'),
        hint(merge ? 'Combine the versions below. Importing updates the saved memory.' :
          'This edit stays on your device until import.'),
        field(merge ? 'Final memory' : 'Memory', area), field('Type', type), error,
        el('div', { class: 'history-pages' }, button('Cancel edit', () => finish(false)),
          button(merge ? 'Stage merge' : 'Select edited memory', () => {
            try {
              const original = originals.get(note) ?? { ...note };
              stageEdit(data, note, area.value, type.value, records, merge);
              originals.set(note, original);
              finish(true);
            } catch (e) {
              error.textContent = e.message;
              area.focus();
            }
          }, 'primary')));
      filter.hidden = tabs.hidden = list.hidden = guide.hidden = pages.hidden = filterHint.hidden = true;
      input.disabled = mode.disabled = apply.disabled = syncButton.disabled = true;
      editor.hidden = false;
      area.focus();
      function finish(changed) {
        editor.hidden = true;
        editor.replaceChildren();
        filter.hidden = tabs.hidden = list.hidden = guide.hidden = pages.hidden = false;
        input.disabled = mode.disabled = syncButton.disabled = false;
        if (changed) {
          refreshQueues();
          render(note);
        } else {
          filterHint.hidden = !search.value.trim() && queue.value === 'all';
          update();
          trigger.focus();
        }
      }
    }
    function noteActions(item, disabled) {
      const saved = compareTo(item);
      const info = el('div', { class: 'history-review' });
      if (item.confidence && !item.edited) info.append(el('span', { class: 'history-confidence', 'data-level': item.confidence }, item.confidence + ' confidence'));
      // The caption already names a review file's source. Keep extra text for warnings.
      if (item.review && item.reason && !item.edited && (!data.bundle || item.localConflict || item.conflict || item.similar)) {
        info.append(hint(item.reason));
      }
      const source = sourceMessage(data, item);
      if (source.text && !source.sensitive && !item.redacted && (source.text !== item.body || item.evidence)) {
        const messages = (item.evidence || [item.message]).map(i => threads[item.thread].messages[i]);
        if (messages.every(m => m && !m.sensitive && !sensitive(m.text))) {
          info.append(el('details', {}, el('summary', {}, messages.length > 1 ? 'Source exchange' : 'Source message'),
            ...messages.map(m => el('p', { dir: 'auto' }, el('strong', {}, m.role === 'user' ? 'User' : 'Assistant'), '\n', m.text))));
        }
      }
      if (saved) {
        const why = item.merge ? 'Merge staged' : item.duplicate ? 'Already saved' : item.conflict ? 'Possible conflict' : 'Similar memory';
        info.append(el('div', { class: 'history-compare' }, el('strong', {}, why),
          el('p', { dir: 'auto' }, saved.body),
          hint(item.merge ? 'Importing will update this memory.' : item.duplicate ? 'Select to reuse for a message or link.' :
            'Leave unchecked to keep the saved version. Select to add a separate memory.')));
      }
      if (!disabled && !item.duplicate && !item.committed) {
        info.append(button(item.merge ? 'Edit merge' : 'Edit', event => edit(item, item.merge, event.currentTarget), 'text-button'));
        if (saved?.version && !item.merge) {
          info.append(button('Merge…', event => edit(item, saved, event.currentTarget), 'text-button'));
        }
        if (originals.has(item)) info.append(button('Undo edit', () => {
          clearApprovals(data, item, item.merge);
          delete item.merge;
          delete item.edited;
          Object.assign(item, originals.get(item));
          originals.delete(item);
          refreshQueues();
          render(item);
        }, 'text-button'));
      }
      return info;
    }
    function display(row, i) {
      const { item } = row;
      const [caption, body, heading] = description(row);
      const reason = restriction(row);
      const check = el('input', { type: 'checkbox', name: tab });
      check.disabled = Boolean(reason);
      check.checked = item.selected && !reason;
      check.addEventListener('change', () => { item.selected = check.checked; update(); });
      const flag = item.duplicate ? 'Reuse' : item.merge ? 'Merge' : item.edited ? 'Edited' :
        item.sensitive ? 'Sensitive' : needsReview(item) || data.bundle && tab === 'note' ? 'Review' : '';
      const label = el('label', { class: 'history-check' }, check, el('span', {},
        ...(flag ? [el('strong', { class: 'history-flag' }, flag)] : []), meta(reason, caption)));
      const text = el('div', { id: 'history-row-' + i, class: 'history-text', dir: 'auto' });
      check.setAttribute('aria-describedby', text.id);
      if (body.length > 320) {
        text.append(el('details', {}, el('summary', {}, body.slice(0, 210) + '…'), el('p', {}, body)));
      } else text.textContent = body;
      if (heading) text.prepend(el('strong', {}, heading), '\n');
      const box = el('div', { class: 'history-item' }, label, text);
      if (tab === 'note' && !item.sensitive) box.append(noteActions(item, reason));
      return box;
    }
    function matches() {
      const term = search.value.trim().toLowerCase();
      const category = queues.find(q => q.key === queue.value);
      const filtered = tab === 'note' && category ? rows.note.filter(row => category.test(row.item)) : rows[tab];
      return term ? filtered.filter(row => description(row).some(value => value.toLowerCase().includes(term))) : filtered;
    }
    function canSelectTogether(row) {
      const { item } = row;
      return tab !== 'link' && tab !== 'file' && !(data.bundle && tab === 'note') &&
        !item.sensitive && !needsReview(item) && !item.duplicate && !restriction(row);
    }
    function setSelection(on) {
      for (const row of matches()) if (!on || canSelectTogether(row)) row.item.selected = on;
      render();
    }
    function render(focus) {
      const filtered = matches(), end = Math.ceil(filtered.length / 30);
      page = Math.min(page, Math.max(0, end - 1));
      const visible = filtered.slice(page * 30, (page + 1) * 30);
      queue.hidden = tab !== 'note' || queues.length === 1;
      all.hidden = !filtered.some(canSelectTogether);
      filterHint.hidden = !search.value.trim() && queue.value === 'all';
      none.textContent = filterHint.hidden ? 'Clear all' : 'Clear matching';
      filter.hidden = !rows[tab].length;
      update();
      list.replaceChildren(...visible.map(display));
      if (!filtered.length) list.append(hint(!filterHint.hidden ? 'No matching items.' :
        tab === 'note' ? 'No memories suggested.' + (enabled && !data.bundle ? ' Choose a mode with conversations to save messages.' : '') : 'No items here.'));
      list.scrollTop = 0;
      if (focus) {
        const index = visible.findIndex(row => row.item === focus);
        (list.children[index]?.querySelector('input') ?? search).focus();
      }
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
        ? ' Unchecking a memory leaves its message selected. Review Messages separately.' : '');
      queue.value = 'all';
      search.value = '';
      page = 0;
      render();
    }
    for (const [key, label] of Object.entries(labels)) {
      buttons[key] = button(label, () => choose(key), 'text-button');
      tabs.append(buttons[key]);
    }
    search.addEventListener('input', () => { page = 0; render(); });
    queue.addEventListener('change', () => { page = 0; render(); });
    panel.replaceChildren(metrics, tabs, guide, filter, filterHint, list, pages, editor);
    return () => {
      limits.hidden = data.mode === 'memories';
      buttons.message.hidden = data.bundle || data.mode === 'memories';
      buttons.file.hidden = data.bundle || data.mode !== 'files';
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
        { active, merge: async (record, note) => {
          const { memory } = await api('/profiles/' + profile.id + '/memories/' + record.id, 'PATCH',
            { title: note.title, body: note.body, kind: note.kind, version: record.version });
          return memory.id;
        }, progress: ({ done, total }) => {
          if (!active()) return;
          progress.max = total;
          progress.value = done;
          status.textContent = 'Importing ' + done + ' of ' + total + '…';
        } });
      if (!active()) return;
      status.textContent = 'Imported into ' + profile.name + ' · ' + summary(result) + ' · ' + result.skipped + ' skipped';
      preview.replaceChildren();
      compact(0);
      limits.hidden = counts.hidden = apply.hidden = true;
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
  return () => {
    closed = true;
    plan = review = null;
    preview.replaceChildren();
    status.textContent = '';
  };
}
