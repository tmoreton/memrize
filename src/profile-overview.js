import { durableHistory, historyTitle, projectReference } from '../public/history-read.js';
import { isSyncedHistory } from '../public/memory-text.js';
import { day, messageCount } from './organizer-inbox.js';
import { active, fingerprint, normalize, safeText, untouched } from './organizer-rules.js';
import { stableId, words } from './workspace-records.js';
import { sameRevision } from './trash.js';

const about = /^(?:Name|Role|Location|Workplace|About me|Time ?zone|Job title|Team|Company|Identity|Profession) · /iu;
const decision = /^(?:Decision|Reason|Rationale|Requirement) · /iu;
const project = /^Project · (.+)$/iu;
const generic = /^(?:a |an |our |my |the )?(?:app|project|website|site|service|company|team|repo|repository|product|code|work|setup|tool|system|update|feature|test|task|workflow)$/iu;
const noise = /^(?:(?:Codex|Claude Code|Claude|ChatGPT) (?:history|session)\b|untitled\b)/iu;
const priority = ['About', 'Projects', 'Decisions', 'Preferences', 'Workflows', 'Facts'];
const byDate = (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
const nameKey = name => normalize(name).replace(/\s+/gu, ' ');
const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const mentions = (text, name) => new RegExp('(?:^|[^\\p{L}\\p{N}_])' + escaped(name) + '(?![\\p{L}\\p{N}_])', 'iu').test(text);

export function overviewLinkId(profile, type, from, to) {
  const stamp = row => [row.id, row.createdAt, row.version, row.graphVersion ?? 0];
  return stableId([profile, type, stamp(from), stamp(to)]);
}

function classify(title, kind) {
  if (about.test(title)) return 'About';
  if (project.test(title)) return 'Projects';
  if (decision.test(title)) return 'Decisions';
  return kind === 'Workflow' ? 'Workflows' : kind === 'Preference' ? 'Preferences' : 'Facts';
}

// Keep private bodies server-side. Pending evidence has no memory ID and
// never participates in agent recall, graph export or confirmed link counts.
export function evidenceFor(rows, config, now = Date.now()) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const current = ref => ref && sameRevision(byId.get(ref.id), ref) && active(byId.get(ref.id));
  const suggestions = config.suggestions.filter(s => (!s.to || current(s.to)) &&
    (s.note ? s.note.received + config.retentionDays * day > now : current(s.from)));
  const clutter = new Set(suggestions.filter(s => s.action === 'archive').map(s => s.from.id));
  const entries = [];
  function add(row, pending) {
    const { id, body, kind } = row;
    if (!safeText(body) || !safeText(row.title) || !active(row) || row.status === 'conflicting' || clutter.has(id)) return;
    const synced = isSyncedHistory(row);
    const durable = durableHistory(body);
    if (synced && untouched(row) && !durable && !row.links?.length && row.status !== 'pinned') return;
    let title = durable && (synced || pending || row.title === body) ? historyTitle(body) : row.title;
    if (noise.test(title)) return;
    let topic = classify(title, kind);
    const value = title.split(' · ')[1]?.trim();
    // A model-only suggestion can stay in Review while awaiting a
    // grounded caption. Do not turn a one-off request into a subject.
    let ungrounded = pending && !durable && (!value || !mentions(body, value) ||
      /^(?:please|can you|let['’]s|we need|i want|i need|next steps?)\b/iu.test(body));
    if (ungrounded) {
      topic = 'Facts';
      title = 'Unconfirmed suggestion';
    }
    if (topic === 'Projects') {
      const name = title.match(project)[1].trim();
      if (name.length < 2 || name.endsWith('…') || generic.test(name) || (pending && !mentions(body, name))) {
        // A generated project label is never evidence of a project name.
        topic = 'Facts';
        ungrounded = pending;
        if (ungrounded) title = 'Unconfirmed project mention';
      }
    }
    const updatedAt = pending ? row.at : row.updatedAt;
    const key = stableId([pending, id, row.createdAt, row.version, row.graphVersion, updatedAt, body, title, kind]);
    entries.push({ key, id, title, body, kind, topic, updatedAt, pending, ungrounded, row });
  }
  for (const row of rows) add(row, false);
  for (const s of suggestions) {
    if (s.note && ['save', 'part_of', 'related_to'].includes(s.action)) add({ ...s.note, id: s.id }, true);
  }
  return { entries: entries.sort(byDate), suggestions };
}

// Model annotations only refer to immutable evidence revisions. Missing or
// changed evidence invalidates a group instead of leaving a stale summary.
function annotations(entries, config) {
  const current = new Map(entries.map(e => [e.key, e]));
  const grouped = new Set(), links = [];
  if (config.reflect && config.model) for (const page of config.reflections ?? []) {
    const refs = page.refs.map(key => current.get(key));
    const intact = new Set();
    for (const { members, topic, label, start, size } of page.groups) {
      const matched = members.map(i => refs[i]);
      if (!matched.length || matched.some(e => !e)) continue;
      const value = matched[0].body.slice(start, start + size);
      if (!value || topic === 'Projects' && generic.test(value)) continue;
      for (const i of members) intact.add(i);
      if (matched.some(e => grouped.has(e))) continue;
      for (const entry of matched) {
        grouped.add(entry);
        entry.topic = topic;
        entry.title = label + ' · ' + value;
        entry.cluster = matched[0].key;
      }
    }
    for (const edge of page.edges) {
      if (intact.has(edge.from) && intact.has(edge.to)) links.push({ from: refs[edge.from], to: refs[edge.to], type: edge.type });
    }
  }
  return links;
}

function entitiesFor(entries, now) {
  const parents = new Map();
  const find = a => {
    let root = a;
    while (parents.has(root)) root = parents.get(root);
    if (root !== a) parents.set(a, root);
    return root;
  };
  const first = new Map();
  for (const entry of entries) {
    const keys = ['body:' + fingerprint(entry.body)];
    if (entry.cluster) keys.push('cluster:' + entry.cluster);
    if (entry.topic === 'Projects') keys.push('project:' + nameKey(entry.title));
    for (const key of keys) {
      if (!first.has(key)) first.set(key, entry);
      const a = find(entry), b = find(first.get(key));
      if (a !== b) parents.set(a, b);
    }
  }
  const groups = new Map();
  for (const entry of entries) {
    const root = find(entry);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(entry);
  }
  return [...groups.values()].map(items => {
    items.sort((a, b) => Number(a.pending) - Number(b.pending) || Number(b.row.status === 'pinned') - Number(a.row.status === 'pinned') || byDate(a, b));
    const primary = items[0];
    const updatedAt = Math.max(...items.map(item => item.updatedAt));
    const entity = { id: primary.id, title: primary.title, topic: primary.topic, kind: primary.kind, updatedAt,
      provisional: primary.pending, dormant: primary.topic === 'Projects' && now - updatedAt >= 90 * day &&
        !items.some(e => e.row.status === 'pinned'),
      evidence: items.map(({ id, row, pending }) => ({ id, title: row.title, pending })) };
    for (const item of items) item.entity = entity;
    return entity;
  });
}

function connections(profile, entries, suggestions, inferred, config, now) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const seen = new Set(), edges = [];
  const dismissed = new Set(config.dismissedLinks ?? []);
  function add(a, b, type, confirmed = false) {
    if (!a?.entity || !b?.entity || a.entity === b.entity || !['related_to', 'part_of'].includes(type)) return;
    const from = a.entity.id, to = b.entity.id;
    const pair = [from, to].sort().join('/');
    if (seen.has(pair)) return;
    seen.add(pair);
    const edge = { from, to, type, confirmed };
    if (!confirmed && !a.pending && !b.pending && a.entity.evidence.length === 1 && b.entity.evidence.length === 1) {
      edge.id = overviewLinkId(profile, type, a.row, b.row);
      if (dismissed.has(edge.id)) return;
    }
    if (confirmed && type === 'part_of' && b.entity.topic === 'Projects' && a.updatedAt > b.entity.updatedAt) {
      b.entity.updatedAt = a.updatedAt;
      if (now - a.updatedAt < 90 * day) b.entity.dormant = false;
    }
    edges.push(edge);
  }
  for (const entry of entries) for (const edge of entry.row.links ?? []) {
    if (edge.from !== entry.id) continue;
    const other = byId.get(edge.to);
    if (other?.row.links?.some(e => e.from === edge.from && e.to === edge.to && e.type === edge.type)) {
      add(entry, other, edge.type, true);
    }
  }
  for (const s of suggestions) {
    const from = byId.get(s.note ? s.id : s.from?.id), to = byId.get(s.to?.id);
    if (s.note && s.action === 'part_of') {
      const name = to?.entity.title.match(project)?.[1];
      if (!name || !from || !mentions(from.body, name)) continue;
    }
    add(from, to, s.action);
  }
  for (const edge of inferred) add(edge.from, edge.to, edge.type);

  // Index exact named mentions. A shared tool or generic word by itself
  // is insufficient to infer a relationship between two projects.
  const index = new Map();
  for (const item of entries) {
    if (item.entity.topic !== 'Projects' || item.entity.id !== item.id) continue;
    const name = item.entity.title.match(project)?.[1];
    if (!name || name.length < 3 || generic.test(name)) continue;
    const [term] = words(name);
    if (!index.has(term)) index.set(term, []);
    index.get(term).push({ item, name });
  }
  for (const entry of entries) {
    if (entry.entity.topic === 'Projects' || entry.entity.topic === 'About') continue;
    const matches = [];
    for (const term of new Set(words(entry.body))) for (const candidate of index.get(term) ?? []) {
      if (mentions(entry.body, candidate.name)) matches.push(candidate.item);
    }
    const name = matches.length === 1 && matches[0].entity.title.match(project)?.[1];
    if (name && projectReference(entry.body) === nameKey(name)) add(entry, matches[0], 'part_of');
  }
  return edges;
}

export function profileOverview(profile, rows, config, now = Date.now()) {
  const { entries, suggestions } = evidenceFor(rows, config, now);
  const inferred = annotations(entries, config);
  const visible = entries.filter(e => !e.ungrounded || e.cluster);
  const entities = entitiesFor(visible, now);
  const edges = connections(profile, visible, suggestions, inferred, config, now);
  entities.sort((a, b) => priority.indexOf(a.topic) - priority.indexOf(b.topic) || Number(a.dormant) - Number(b.dormant) || byDate(a, b));
  return { enabled: config.enabled, entities, edges, pending: messageCount(config), reviewCount: suggestions.length,
    analyzedAt: config.lastReflection?.at ?? null, activity: [config.lastRun, ...config.previousRuns ?? []].filter(Boolean) };
}
