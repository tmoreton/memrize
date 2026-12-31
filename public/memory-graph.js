import { sameCaption } from './memory-text.js';

// The first label reads from the source. The second reads from the destination.
const labels = new Map([
  ['related_to', ['Related to']],
  ['part_of', ['Part of', 'Includes']],
  ['depends_on', ['Depends on', 'Required by']],
  ['supersedes', ['Supersedes', 'Superseded by']],
  ['contradicts', ['Contradicts']],
  ['decided_because', ['Decided because of', 'Reason for']],
]);
export const statuses = new Map([
  ['active', 'Active'], ['pinned', 'Pinned'], ['conflicting', 'Conflicting'],
  ['superseded', 'Superseded'], ['archived', 'Archived'],
]);

export function relationshipLabel(link, id) {
  const [forward, backward] = labels.get(link.type);
  return link.from === id ? forward : backward || forward;
}

// Keep one copy of each confirmed edge in the file. Suggestions stay local to the source.
export function profileExport(profile, records) {
  const links = [];
  const memories = records.map(({ links: edges = [], graphVersion, ...memory }) => {
    for (const { from, to, type } of edges) if (from === memory.id) links.push({ from, to, type });
    return memory;
  });
  return { format: 'memeriz.v2', profile, memories, links };
}

export function planImport(data, kinds) {
  const graph = data?.format === 'memeriz.v2';
  if ((!graph && data?.format !== 'memeriz.v1') || !Array.isArray(data.memories) || (graph && !Array.isArray(data.links))) {
    throw new Error('Choose a memrize.ai memory JSON export.');
  }
  const items = [];
  const unique = new Map();
  const source = new Map();
  const flags = new Map();
  const current = new Set();
  const merged = new Set();
  for (const [index, record] of data.memories.entries()) {
    if (typeof record?.title !== 'string' || typeof record.body !== 'string' || !kinds.includes(record.kind)
        || (graph && (typeof record.id !== 'string' || !record.id || source.has(record.id) || !statuses.has(record.status ?? 'active')))) {
      throw new Error(`Memory ${index + 1} is invalid. Choose a valid memrize.ai export.`);
    }
    const item = { title: record.title.normalize('NFC').trim(), body: record.body.normalize('NFC').trim(), kind: record.kind };
    const key = JSON.stringify(item);
    if (!unique.has(key)) unique.set(key, items.push(item) - 1);
    else merged.add(unique.get(key));
    const position = unique.get(key);
    if (!graph) continue;
    source.set(record.id, position);
    // An archived auto-save and its active recapture can be identical.
    // Keep the current copy searchable regardless of export order.
    if (!['archived', 'superseded'].includes(record.status)) current.add(position);
    if (record.status === 'pinned') flags.set(position, 'pinned');
    else if (record.status === 'archived' && !current.has(position)) flags.set(position, 'archived');
    if (current.has(position) && flags.get(position) === 'archived') flags.delete(position);
  }
  const links = graph ? data.links.map(link => {
    if (!labels.has(link?.type) || !source.has(link.from) || !source.has(link.to) || link.from === link.to) {
      throw new Error('A relationship is invalid or references a memory outside this file.');
    }
    return { from: source.get(link.from), to: source.get(link.to), type: link.type };
  }) : [];
  // Replaying an older copy's replacement would retire the current copy too.
  const restorable = links.filter(edge => edge.type !== 'supersedes' || !merged.has(edge.to) || !current.has(edge.to));
  return { items, links: orderReplacements(restorable), flags, skipped: links.length - restorable.length };
}

// A note may replace an older note only while it is current. Replay the
// oldest replacement first, even across batches and unordered exports.
function orderReplacements(links) {
  const newer = new Map();
  const counts = new Map();
  const ordered = [];
  for (const link of links) {
    if (link.type !== 'supersedes' || link.from === link.to) ordered.push(link);
    else {
      if (newer.has(link.to)) throw new Error('A memory can have only one replacement.');
      newer.set(link.to, link);
      counts.set(link.from, (counts.get(link.from) ?? 0) + 1);
    }
  }
  const queue = [...newer.keys()].filter(id => !counts.has(id));
  for (const id of queue) {
    const link = newer.get(id);
    if (!link) continue;
    ordered.push(link);
    counts.set(link.from, counts.get(link.from) - 1);
    if (!counts.get(link.from)) queue.push(link.from);
  }
  if (ordered.length !== links.length) throw new Error('Circular replacements cannot be imported.');
  return ordered;
}

// Reattach after every note batch has returned IDs, including notes already in the destination.
export async function importRelationships(plan, ids, post, running) {
  if (ids.length !== plan.items.length || ids.some(id => !id)) throw new Error('Some destination memories were unavailable.');
  const changes = [];
  let skipped = plan.skipped ?? 0;
  for (const { from, to, type } of plan.links) {
    if (ids[from] === ids[to]) skipped++;
    else changes.push({ from: ids[from], to: ids[to], type });
  }
  for (const [index, status] of plan.flags) changes.push({ id: ids[index], status });
  let applied = 0;
  for (let start = 0; start < changes.length; start += 25) {
    if (!running()) return null;
    const batch = changes.slice(start, start + 25);
    const result = await post({ statuses: batch.filter(c => c.status), links: batch.filter(c => c.type) });
    applied += result.applied;
    skipped += result.skipped;
  }
  return { applied, skipped };
}

export function memoryGraph({ profile, api, dialog, element, field, select, button, showMemory, refresh }) {
  const path = '/profiles/' + profile.id + '/memories';
  const related = memory => path + '/' + memory.id + '/related';
  const action = (title, click, label = title) => element('button', { type: 'button', class: 'text-button',
    'aria-label': label, click }, title);
  const hint = text => element('p', { class: 'muted' }, text);
  const title = memory => element('strong', {}, memory.title);
  const caption = memory => [memory.kind, memory.status && memory.status !== 'active' && statuses.get(memory.status)].filter(Boolean).join(' · ');
  const errorPanel = (message, retry) => element('div', { role: 'alert' }, hint(message), action('Try again', retry));
  const back = click => button('Back', click);

  async function open(id, trail = []) {
    const panel = hint('Opening memory…');
    dialog({ title: profile.name, controls: [panel] });
    try {
      const { memory } = await api(path + '/' + id);
      if (panel.isConnected) showMemory(memory, trail);
    } catch (error) {
      if (panel.isConnected) panel.replaceWith(errorPanel(error.message, () => open(id, trail)));
    }
  }

  // Both the manual link picker and the graph entry point can browse the whole profile.
  function pick(memory) {
    const search = element('input', { type: 'search', placeholder: 'Find a memory', maxlength: '200', 'aria-label': 'Find a memory' });
    const rows = element('div', { class: 'memory-picker', 'aria-live': 'polite' });
    dialog({ title: memory ? 'Link a memory' : 'Memory graph',
      description: memory ? 'Choose a memory to link to “' + memory.title + '”.' : 'Choose a memory to explore its links in ' + profile.name + '.',
      controls: [search, rows], extra: memory ? [back(() => open(memory.id))] : [], dismiss: !memory });
    let serial = 0;
    let timer;
    async function find(offset = 0) {
      const request = ++serial;
      const query = search.value.trim();
      const params = new URLSearchParams({ offset, limit: 16 });
      if (query) params.set('q', query);
      const loading = hint('Loading…');
      rows.append(loading);
      try {
        const page = await api(path + '?' + params);
        if (!rows.isConnected || serial !== request) return;
        loading.remove();
        for (const item of page.items) {
          if (memory?.id === item.id) continue;
          rows.append(element('button', { class: 'relation-target', type: 'button',
            click: () => memory ? review(memory, item) : graph(item) }, hint(caption(item)), title(item),
            ...(sameCaption(item.title, item.preview) ? [] : [hint(item.preview)])));
        }
        if (page.nextOffset !== null) rows.append(action('Load more', event => {
          event.currentTarget.remove();
          void find(page.nextOffset);
        }));
        if (!rows.children.length) rows.append(hint(query ? 'No matches. Clear your search to browse all memories.'
          : memory ? 'Save another memory in this profile to create a link.' : 'Save a memory to start exploring.'));
      } catch (error) {
        if (serial === request) loading.replaceWith(errorPanel(error.message, event => {
          event.currentTarget.parentElement.remove();
          void find(offset);
        }));
      }
    }
    search.addEventListener('input', () => {
      serial++;
      clearTimeout(timer);
      rows.replaceChildren();
      timer = setTimeout(() => { if (rows.isConnected) void find(); }, 200);
    });
    void find();
  }

  async function update(memory, body, panel) {
    await api(related(memory), 'POST', body);
    void refresh();
    if (panel.isConnected) await open(memory.id);
  }

  function statusDialog(memory, current) {
    const choices = [
      ['active', 'Active', 'Include this memory in normal recall.'],
      ['pinned', 'Pinned', 'Give this memory priority when it matches a search.'],
      ['archived', 'Archived', 'Keep this memory in your profile and exclude it from automatic recall.'],
    ];
    const picker = select('status', choices, current);
    const help = hint('');
    function explain() { help.textContent = choices.find(choice => choice[0] === picker.value)[2]; }
    picker.addEventListener('change', explain);
    explain();
    dialog({ title: 'Change status', description: memory.title,
      controls: [field('Memory status', picker), help], cancel: () => open(memory.id),
      action: 'Save status', submit: ({ status }) => update(memory, { action: 'status', status }, help) });
  }

  function review(memory, other, suggestion) {
    const choices = [...labels].flatMap(([type, pair]) => pair.map((label, index) => [index ? 'reverse-' + type : type, label]));
    const picker = select('type', choices, suggestion?.type);
    const note = hint('');
    function explain() {
      note.textContent = ({
        supersedes: 'The second memory will be superseded and excluded from normal recall.',
        'reverse-supersedes': 'The first memory will be superseded and excluded from normal recall.',
        contradicts: 'Both memories will be marked as conflicting until you remove the link.',
      })[picker.value] ?? 'You can follow this link from either memory.';
    }
    picker.addEventListener('change', explain);
    explain();
    dialog({ title: suggestion ? 'Review suggested link' : 'Link memories', description: profile.name,
      controls: [title(memory), field('Relationship', picker), title(other),
        ...(sameCaption(other.title, other.preview) ? [] : [hint(other.preview)]), note],
      action: 'Confirm link', cancel: () => suggestion ? open(memory.id) : pick(memory),
      submit: ({ type }) => {
        const [from, to] = type.startsWith('reverse-') ? [other.id, memory.id] : [memory.id, other.id];
        return update(memory, { action: 'link', from, to, type: type.replace(/^reverse-/u, '') }, note);
      } });
  }

  function unlink(memory, link) {
    const note = hint(link.type === 'supersedes' ? 'The previous value can appear in agent searches again. Use Forget on the current memory to keep it out of recall.' : 'Both memories will stay in your profile.');
    dialog({ title: 'Remove link?', controls: [title(memory), hint(relationshipLabel(link, memory.id)), title(link.memory), note],
      action: 'Remove link', cancel: () => open(memory.id), danger: true,
      submit: () => update(memory, { action: 'unlink', from: link.from, to: link.to, type: link.type }, note) });
  }

  function details(memory, trail) {
    const panel = element('section', { class: 'memory-links', 'aria-label': 'Memory relationships' });
    const statusControl = element('span', { class: 'memory-status' });
    function showStatus(status) {
      const fixed = ['conflicting', 'superseded'].includes(status);
      if (statusControl.firstChild?.dataset.status === status) return fixed;
      const label = statuses.get(status);
      const value = fixed ? element('span', { class: 'badge' }, label)
        : button(label, () => statusDialog(memory, status), 'quiet with-chevron',
          { 'aria-label': 'Change status, currently ' + label, 'aria-haspopup': 'dialog', title: 'Change status' });
      value.dataset.status = status;
      statusControl.replaceChildren(value);
      return fixed;
    }
    async function load() {
      panel.setAttribute('aria-busy', 'true');
      try {
        const { status = 'active', links, suggestions } = await api(related(memory));
        if (!panel.isConnected) return;
        const fixed = showStatus(status);
        panel.replaceChildren();
        if (fixed) panel.append(hint('Remove the ' + (status === 'superseded' ? 'replacement' : 'contradiction') + ' link to change this status.'));
        const advanced = element('details', { class: 'link-suggestions' },
          element('summary', {}, 'Related memories (' + links.length + ')'));
        if (links.length) panel.append(advanced);
        const next = [...trail, memory.id].slice(-30);
        const row = (link, label, control) => element('div', { class: 'relation-row' },
          element('button', { class: 'relation-target', type: 'button', click: () => open(link.memory.id, next) },
            hint(label), title(link.memory)), control);
        for (const link of links) advanced.append(row(link, relationshipLabel(link, memory.id),
          action('Unlink', () => unlink(memory, link), 'Remove link to ' + link.memory.title)));
        if (suggestions.length) {
          const summary = element('summary', {}, 'Suggested links (' + suggestions.length + ')');
          const group = element('details', { class: 'link-suggestions' }, summary,
            ...suggestions.map(suggestion => row(suggestion, suggestion.reason,
              action('Review', () => review(memory, suggestion.memory, suggestion), 'Review link to ' + suggestion.memory.title))));
          panel.append(group);
        }
      } catch (error) {
        panel.replaceChildren(errorPanel(error.message, load));
      } finally {
        panel.removeAttribute('aria-busy');
      }
    }
    showStatus(memory.status ?? 'active');
    void load();
    return { panel, statusControl };
  }

  // A bounded neighborhood keeps long titles readable and every node keyboard-accessible.
  function graph(memory, trail = []) {
    const panel = element('div', { class: 'graph-view' });
    dialog({ title: 'Memory graph', description: profile.name + ' · Select a linked memory to explore its connections.',
      controls: [panel], extra: [
        ...(trail.length ? [back(() => graph(trail.at(-1), trail.slice(0, -1)))] : []),
        button('Find memory', () => pick()), button('Link memory', () => pick(memory)),
      ] });
    async function draw() {
      panel.replaceChildren(hint('Loading graph…'));
      try {
        const { links, status } = await api(related(memory));
        if (!panel.isConnected) return;
        const root = element('button', { class: 'graph-root', type: 'button', click: () => open(memory.id) },
          hint(caption({ ...memory, status })), title(memory), hint('Open memory ↗'));
        const branches = element('div', { class: 'graph-branches' });
        for (const link of links) branches.append(element('div', { class: 'graph-branch' },
          element('button', { type: 'button', class: 'graph-node', click: () => graph(link.memory, [...trail, memory].slice(-30)) },
            hint(relationshipLabel(link, memory.id)), title(link.memory), hint(caption(link.memory)))));
        panel.replaceChildren(root, links.length ? branches : hint('Link another memory to add a connection.'));
      } catch (error) {
        panel.replaceChildren(errorPanel(error.message, draw));
      }
    }
    void draw();
  }

  return { details, pick, graph, back: trail => back(() => open(trail.at(-1), trail.slice(0, -1))) };
}
