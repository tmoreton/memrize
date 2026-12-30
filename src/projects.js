import { projectAliases } from './auto-save.js';
import { projectMembers, rowsById } from './memory-graph.js';
import { belongs, memberships } from './project-membership.js';
import { contentKey, summarizeMemory } from './workspace-records.js';

const current = row => ['active', 'pinned'].includes(row.status ?? 'active');
const title = /^project(?: ?[:·] ?| )(.+)$/iu;
export const projectName = row => title.exec(row.title)?.[1]?.trim() ?? row.title;
const description = row => projectAliases(row).length
  ? row.body.slice(row.body.indexOf(' ·', 10) + 2).trim() : row.body;
const newest = (a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id);
const role = row => row.status === 'conflicting' ? 'conflict'
  : /^next step(?: · |:)/iu.test(row.title) ? 'next'
  : /^decision(?: · |:)/iu.test(row.title) ? 'decision' : 'note';

function summary(row) {
  const { id, version, updatedAt, source, title, status = 'active' } = row;
  return { id, version, updatedAt, source, title, status, preview: summarizeMemory(row).preview, role: role(row) };
}

// A directory uses the label-only graph pages, then fetches just the selected
// project headers. Never load the entire profile's bodies to list projects.
export async function listProjects(store, profile, { offset = 0, limit = 30 } = {}) {
  const nodes = new Map(), parents = new Map();
  function add({ from, to }) {
    if (!parents.has(to)) parents.set(to, new Set());
    parents.get(to).add(from);
  }
  let after;
  do {
    const page = await store.graphPage(profile, after, true);
    for (const row of page.items) nodes.set(row.id, row);
    after = page.next;
  } while (after);
  for (const row of nodes.values()) {
    for (const edge of row.links) {
      if (edge.type === 'part_of' && edge.to === row.id && nodes.get(edge.from)?.links.some(other =>
        other.type === edge.type && other.from === edge.from && other.to === row.id)) add(edge);
    }
  }
  for (const ref of await memberships(store, profile)) {
    if (belongs(ref, nodes.get(ref.from), nodes.get(ref.to))) add(ref);
  }
  const anchors = [...nodes.values()].filter(row => current(row) && (title.test(row.title) || parents.has(row.id)))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const page = anchors.slice(offset, offset + limit);
  const rows = await rowsById(store, profile, page.map(row => row.id));
  const projects = [];
  for (const node of page) {
    const row = rows.get(node.id);
    if (!row || !current(row) || row.createdAt !== node.createdAt) continue;
    const members = [...(parents.get(row.id) ?? [])].filter(id => nodes.has(id) && (current(nodes.get(id)) || nodes.get(id).status === 'conflicting'));
    projects.push({ id: row.id, name: projectName(row), aliases: projectAliases(row),
      description: description(row).slice(0, 240), count: members.length, version: row.version });
  }
  return { projects, nextOffset: offset + limit < anchors.length ? offset + limit : null };
}

// The briefing is built from current authorized records, without a scheduled
// model call, cached private text or a fallback to unrelated profile memories.
export async function projectBrief(store, profile, { projectId, since, offset = 0, limit = 30 }, dashboard = false) {
  const asOf = Date.now();
  const added = new Map();
  const scope = await projectMembers(store, profile, projectId, { added });
  const anchor = scope.get(projectId);
  if (!anchor) return null;
  const rows = [...scope.values()].filter(row => row !== anchor && (current(row) || row.status === 'conflicting')).sort(newest);
  const members = rows.map(summary);
  // Fill each short section with distinct content. Compare the complete
  // notes, since opposing decisions can have identical truncated previews.
  // Keep conflicts, changes and the browsable list attributable by ID.
  function pick(type) {
    const picked = new Map();
    for (const item of members) {
      if (item.role !== type) continue;
      const key = type === 'conflict' ? item.id : contentKey(scope.get(item.id));
      if (!picked.has(key)) picked.set(key, item);
      if (picked.size === 3) break;
    }
    return [...picked.values()];
  }
  const changedAt = row => Math.max(row.updatedAt, added.get(row.id) ?? 0);
  const changed = since === undefined ? [] : members.filter(item => changedAt(item) > since)
    .sort((a, b) => changedAt(b) - changedAt(a) || newest(a, b));
  const brief = { projectId, name: projectName(anchor), aliases: projectAliases(anchor), asOf,
    overview: { ...summary(anchor), preview: description(anchor).slice(0, 240) },
    count: members.length, decisions: pick('decision'), nextSteps: pick('next'),
    conflicts: pick('conflict'), recent: pick('note'),
    ...(since !== undefined && { since, changedCount: changed.length, changed: changed.slice(0, 5) }) };
  if (dashboard) {
    brief.members = members.slice(offset, offset + limit);
    brief.nextOffset = offset + limit < members.length ? offset + limit : null;
  }
  return brief;
}

export function briefNotes(brief) {
  const rows = [brief.overview, ...brief.decisions, ...brief.nextSteps, ...brief.conflicts, ...brief.recent, ...(brief.changed ?? [])];
  return [...new Map(rows.map(row => [row.id, row])).values()];
}
