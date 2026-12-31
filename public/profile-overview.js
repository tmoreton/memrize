import { relationshipLabel } from './memory-graph.js';

const topics = ['About', 'Projects', 'Decisions', 'Preferences', 'Workflows', 'Facts'];
const recency = (a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title);

// Show each connection once, from the project when possible. Only leaf nodes
// move under a parent. A shared project or a cycle still has a place to open.
export function profileSections({ entities, edges }) {
  const nodes = new Map(entities.map(row => [row.id, { row, branches: [] }]));
  const nested = new Set();
  for (const edge of edges) {
    const source = nodes.get(edge.from), target = nodes.get(edge.to);
    if (!source || !target || source === target) continue;
    const reverse = target.row.topic === 'Projects' && (edge.type === 'part_of' || source.row.topic !== 'Projects');
    const [root, leaf] = reverse ? [target, source] : [source, target];
    root.branches.push({ edge, row: leaf.row });
    if (!['About', 'Projects'].includes(leaf.row.topic)) nested.add(leaf);
  }
  const order = (a, b) => Number(!!a.row.dormant) - Number(!!b.row.dormant)
    || Number(!!a.row.provisional) - Number(!!b.row.provisional) || recency(a.row, b.row);
  const roots = [...nodes.values()].filter(node => !nested.has(node) || node.branches.length).sort(order);
  for (const node of roots) node.branches.sort((a, b) => Number(b.edge.confirmed) - Number(a.edge.confirmed) || order(a, b));
  return topics.map(topic => ({ topic, items: roots.filter(root => root.row.topic === topic) })).filter(group => group.items.length);
}

export function profileOverview({ element: el, button, dialog, data, activity, dateLong, loadMemory, organize, updateLink }) {
  const open = { type: 'button', 'aria-haspopup': 'dialog' };
  const hint = text => el('p', { class: 'muted' }, text);
  const date = at => el('time', { datetime: new Date(at).toISOString() }, dateLong.format(at));
  const caption = title => title.split(' · ').slice(1).join(' · ') || title;
  const visit = ref => ref.pending ? organize(ref.id) : loadMemory(ref.id);
  const sources = row => row.evidence.map(ref => el('button', { ...open, class: 'discovery-hit', click: () => visit(ref) },
    el('small', {}, ref.pending ? 'Review suggestion' : 'Open saved memory'), el('strong', {}, ref.title)));

  function inspect(row) {
    if (row.evidence.length === 1) return visit(row.evidence[0]);
    dialog({ title: row.title, description: 'Sources for this subject', controls: sources(row) });
  }

  function connection(row, parent, edge, dismiss = false) {
    const canReview = !edge.confirmed && edge.id;
    const evidence = item => {
      const [ref] = item.evidence;
      if (item.evidence.length === 1 && ref.title === item.title) return sources(item)[0];
      return el('section', { class: 'discovery-list' }, el('strong', {}, item.title), ...sources(item));
    };
    dialog({
      title: dismiss ? 'Dismiss this connection?' : edge.confirmed ? 'Confirmed connection' : 'Suggested connection',
      description: dismiss ? 'Both memories will stay in your profile.' : 'Open the sources to check this relationship.',
      controls: [evidence(parent), hint(relationshipLabel(edge, parent.id)), evidence(row)],
      ...(canReview && {
        extra: dismiss ? [] : [button('Dismiss', () => connection(row, parent, edge, true))],
        action: dismiss ? 'Dismiss link' : 'Confirm link',
        submit: () => updateLink(edge.id, dismiss ? 'dismissLink' : 'confirmLink'),
      }),
    });
  }

  function point(row, parent, edge) {
    const title = caption(row.title);
    const subject = title === row.title ? '' : row.title.split(' · ')[0];
    const label = [edge && relationshipLabel(edge, parent.id), !['Project', 'Decision'].includes(subject) && subject]
      .filter(Boolean).join(' · ');
    const state = edge && !edge.confirmed ? 'Suggested link' : row.provisional ? 'Suggested' : row.dormant ? 'Dormant' : '';
    const count = !state && !edge && row.evidence.length > 1 && row.evidence.length + ' sources';
    const name = el('span', {}, ...(label ? [el('small', {}, label)] : []), title);
    const node = el('button', { ...open, class: 'map-point', 'data-kind': row.kind,
      'aria-label': [state, label, title, count].filter(Boolean).join(' · '),
      click: () => edge ? connection(row, parent, edge) : inspect(row) }, name);
    if (state) node.append(el('span', { class: 'badge' }, state));
    if (count) node.append(el('small', { class: 'source-count' }, count));
    return node;
  }

  function preview(items, limit, render) {
    const visible = items.slice(0, limit).map(render);
    if (items.length > limit) {
      const more = el('details', {}, el('summary', {}, (items.length - limit) + ' more'));
      more.addEventListener('toggle', () => more.append(...items.slice(limit).map(render)), { once: true });
      visible.push(more);
    }
    return visible;
  }

  function tree({ row, branches }) {
    const root = el('div', { class: 'map-tree', 'data-provisional': row.provisional }, point(row));
    if (branches.length) root.append(el('div', { class: 'map-branches' },
      ...preview(branches, 4, branch => el('div', { class: 'map-tree', 'data-provisional': !branch.edge.confirmed },
        point(branch.row, row, branch.edge)))));
    return root;
  }

  if (!activity) {
    return profileSections(data).map(({ topic, items }) => el('section', { class: 'map-section', 'data-topic': topic },
      el('h3', {}, topic, el('span', {}, String(items.length))),
      el('div', { class: 'profile-roots' }, ...preview(items, topic === 'Projects' ? 6 : 5, tree))));
  }

  const runs = data.activity.toSorted((a, b) => b.at - a.at);
  const log = el('section', { class: 'map-section' }, el('h3', {}, 'Automatic memory'));
  if (data.analyzedAt) log.append(hint('Last profile analysis · ' + dateLong.format(data.analyzedAt)));
  if (!runs.length) log.append(hint('Recent automatic changes will appear here.'));
  for (const run of runs) {
    const saved = run.added + ' saved' + (run.promoted ? ', including ' + run.promoted + ' promoted' : '');
    const results = [saved, run.proposed && run.proposed + ' proposed', run.linked + ' linked'].filter(Boolean);
    log.append(el('div', { class: 'profile-run' }, date(run.at), el('strong', {}, results.join(' · ')),
      hint([run.processed + ' processed', run.duplicates + ' duplicate' + (run.duplicates === 1 ? '' : 's'),
        run.skipped + ' skipped'].join(' · '))));
  }
  const recent = el('section', { class: 'map-section' }, el('h3', {}, 'Recently updated'));
  const changes = data.entities.filter(row => row.updatedAt).sort(recency);
  if (!changes.length) recent.append(hint('No recent updates.'));
  recent.append(...preview(changes, 8, row => el('div', { class: 'profile-change' }, point(row), date(row.updatedAt))));
  return [log, recent];
}
