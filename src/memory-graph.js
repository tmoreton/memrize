import { candidate } from './auto-save.js';
import { neighborIds, statusAfterRemoval } from './graph-storage.js';
import { isHistoricalQuery, summarizeMemory } from './workspace-records.js';

const symmetric = new Set(['contradicts', 'related_to']);
const derived = new Set(['conflicting', 'superseded']);
const samePair = (a, b) => (a.from === b.from && a.to === b.to) || (a.to === b.from && a.from === b.to);
const sameEdge = (a, b) => a.type === b.type && samePair(a, b) && (symmetric.has(a.type) || a.from === b.from);
const active = row => !['archived', 'superseded'].includes(row.status);

async function rowsById(store, profile, ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = store.graphRows ? await store.graphRows(profile, unique)
    : await Promise.all(unique.map(id => store.memory(profile, id, true)));
  return new Map(rows.filter(Boolean).map(row => [row.id, row]));
}

function metadata(row, links, status) {
  return { id: row.id, version: row.version, createdAt: row.createdAt, graphVersion: row.graphVersion ?? 0, links, status };
}

function updateEndpoint(row, edge, adding) {
  let links = row.links ?? [];
  if (adding) {
    // Explicit replacement resolves a direct conflict between these two notes.
    if (edge.type === 'supersedes') links = links.filter(e => e.type !== 'contradicts' || !samePair(e, edge));
    links = [...links, edge];
  } else links = links.filter(e => !sameEdge(e, edge));
  let status = statusAfterRemoval(row, links);
  if (adding && edge.type === 'contradicts') status = 'conflicting';
  if (adding && edge.type === 'supersedes' && row.id === edge.to) status = 'superseded';
  return metadata(row, links, status);
}

const missing = { error: 'Choose two existing memories in this profile.', code: 404 };
const stale = { error: 'The memory or permission changed. Reopen the note and try again.', code: 409 };

// Graph changes share one conditional transaction with their backlinks. Neither
// version nor graphVersion comes from the caller. Both guard the read/modify/write.
export async function changeGraph(store, profile, id, input, auth, reviewed) {
  let changes;
  if (input.action === 'status') {
    const row = await store.memory(profile, id, true);
    if (!row) return missing;
    if (reviewed && !reviewed(row)) return stale;
    if (derived.has(row.status)) return { error: 'Remove the conflict or replacement link first.', code: 409 };
    if ((row.status ?? 'active') === input.status) return { ok: true, unchanged: true };
    changes = [metadata(row, row.links ?? [], input.status)];
  } else {
    const { action, ...edge } = input;
    const { from, to, type } = edge;
    if (from === to || (from !== id && to !== id)) return { error: 'Select a different memory to link to this one.', code: 400 };
    const rows = await rowsById(store, profile, [from, to]);
    const source = rows.get(from), target = rows.get(to);
    if (!source || !target) return missing;
    if (reviewed && !reviewed(source, target)) return stale;
    const adding = action === 'link';
    const exists = source.links?.some(e => sameEdge(e, edge)) ?? false;
    if (exists !== (target.links?.some(e => sameEdge(e, edge)) ?? false)) return stale;
    if (exists === adding) return { ok: true, unchanged: true };
    // Only the current decision can replace or be replaced. This also
    // prevents circular replacements without an unbounded graph walk.
    if (adding && ['supersedes', 'contradicts'].includes(type) && (!active(source) || !active(target))) {
      return { error: 'Restore archived memories or remove their replacement before changing the current decision.', code: 409 };
    }
    changes = [source, target].map(row => updateEndpoint(row, edge, adding));
    if (changes.some(row => row.links.length > 24)) return { error: 'Each memory can have 24 links. Remove a link first.', code: 409 };
  }
  return await store.updateGraph(profile, changes, auth) ? { ok: true } : stale;
}

export async function importGraph(store, profile, { statuses, links }) {
  let applied = 0, skipped = 0;
  // Edges can share endpoints. Serialize this small batch so corrections and
  // replacement chains take effect in the order shown in the export.
  for (const edge of links) {
    const result = await changeGraph(store, profile, edge.from, { action: 'link', ...edge });
    if (result.ok && !result.unchanged) applied++;
    else skipped++;
  }
  for (const { id, status } of statuses) {
    const result = await changeGraph(store, profile, id, { action: 'status', status });
    if (result.ok && !result.unchanged) applied++;
    else skipped++;
  }
  return { applied, skipped };
}

function snippet(row) {
  const { id, title, kind, preview, status } = row.preview === undefined ? summarizeMemory(row) : row;
  return { id, title, kind, preview, status: status ?? 'active' };
}

const ignored = new Set(('this that with from uses using used have will they more should their before after about ' +
  'your what when where need must been into here only prefer note memory project team decision work profile workflow ' +
  'fact preference same saved update latest repository requires every').split(' '));
export function keywords(text) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu) ?? [])
    .filter(word => !ignored.has(word) && /\p{L}/u.test(word)));
}

// Suggestions are computed from current content on demand, kept separate
// from confirmed links and never used to change recall or a note's status.
async function suggestions(store, profile, row) {
  if (!active(row)) return [];
  const exclude = new Set([row.id, ...neighborIds(row)]);
  const subject = candidate(row.body);
  const terms = keywords(row.title + ' ' + row.body);
  const title = keywords(row.title);
  const take = async (query, limit) => (await store.listMemories(profile, { query, limit, offset: 0 })).items;
  const [near, recent] = await Promise.all([
    // Confirmed links remain usable even if the vector index is unavailable.
    (store.suggestMemories ? store.suggestMemories(profile, row.id) : take(row.title, 20)).catch(() => []),
    take('', 32),
  ]);
  const matches = new Map(near.map(item => [item.id, item]));
  const proposals = [];
  for (const item of new Map([...near, ...recent].map(item => [item.id, item])).values()) {
    if (exclude.has(item.id) || !active(item)) continue;
    const other = subject && candidate(item.preview);
    const conflict = other && other.subject === subject.subject && other.value !== subject.value;
    const common = [...keywords(item.title + ' ' + item.preview)].filter(term => terms.has(term));
    const strong = common.filter(term => title.has(term) || term.length >= 5);
    if (!conflict && !strong.length && common.length < 2 && !matches.has(item.id)) continue;
    const score = (conflict ? 100 : 0) + strong.length * 2 + common.length + (matches.has(item.id) ? 2 : 0);
    const reason = conflict ? 'Different values for the same preference or fact'
      : common.length ? 'Shared terms · ' + common.slice(0, 3).join(', ').slice(0, 150) : 'Similar meaning';
    proposals.push({ score, suggestion: { type: conflict ? 'contradicts' : 'related_to', memory: snippet(item), reason } });
  }
  return proposals.sort((a, b) => b.score - a.score).slice(0, 5).map(item => item.suggestion);
}

export async function relatedMemories(store, profile, id) {
  const row = await store.memory(profile, id, true);
  if (!row) return null;
  const [neighbors, proposed] = await Promise.all([
    rowsById(store, profile, neighborIds(row)), suggestions(store, profile, row),
  ]);
  const links = [];
  for (const edge of row.links ?? []) {
    const other = neighbors.get(edge.from === id ? edge.to : edge.from);
    if (other?.links?.some(e => sameEdge(e, edge))) links.push({ ...edge, memory: snippet(other) });
  }
  return { status: row.status ?? 'active', links, suggestions: proposed };
}

// First find the best direct matches, then reserve space for confirmed
// one-hop evidence. A neighbor never becomes a second starting point.
export async function projectContext(store, profile, { query, limit }) {
  const historical = isHistoricalQuery(query);
  const visible = row => row && (active(row) || (historical && row.status === 'superseded'));
  const { items } = await store.listMemories(profile, { query, offset: 0, limit });
  const seeds = await rowsById(store, profile, items.slice(0, Math.min(5, Math.ceil(limit / 2))).map(row => row.id));
  const roots = [...seeds.values()].filter(visible);
  const neighbors = await rowsById(store, profile, roots.flatMap(neighborIds).filter(id => !seeds.has(id)));
  const selected = new Map();
  const links = [];
  const add = row => {
    if (visible(row) && selected.size < limit && !selected.has(row.id)) selected.set(row.id, snippet(row));
  };
  for (const item of items) add(seeds.get(item.id));
  const edges = roots.flatMap(row => row.links ?? []).sort((a, b) => {
    const priority = type => ['contradicts', 'supersedes', 'decided_because', 'depends_on', 'part_of', 'related_to'].indexOf(type);
    return priority(a.type) - priority(b.type);
  });
  for (const edge of edges) {
    const from = seeds.get(edge.from) ?? neighbors.get(edge.from);
    const to = seeds.get(edge.to) ?? neighbors.get(edge.to);
    if (!visible(from) || !visible(to) || ![from, to].every(row => row.links?.some(e => sameEdge(e, edge)))) continue;
    add(from);
    add(to);
    if (selected.has(from.id) && selected.has(to.id) && links.length < 48 && !links.some(e => sameEdge(e, edge))) links.push(edge);
  }
  for (const item of items) if (!seeds.has(item.id)) add(item);
  return { results: [...selected.values()], links };
}
