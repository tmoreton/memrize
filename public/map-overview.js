import { durableHistory, historyTitle } from './history-read.js';
import { isSyncedHistory } from './memory-text.js';

// Older sync clients used the first line as the title. Classify only that
// metadata. The graph never needs to load note bodies or transcript text.
function highlight(row) {
  if (row.resource || ['archived', 'superseded'].includes(row.status)) return false;
  if (row.status === 'pinned' || row.status === 'conflicting' || row.links?.length) return true;
  if (!row.synced && !isSyncedHistory(row)) return true;
  // New captures already have a subject heading.
  return row.title.includes(' · ') || durableHistory(row.title);
}

function caption(row) {
  if ((!row.synced && !isSyncedHistory(row)) || row.title.includes(' · ')) return row;
  return { ...row, title: historyTitle(row.title) };
}

const topics = ['About', 'Projects', 'Decisions', 'Preferences', 'Workflows', 'Facts', 'Skills', 'Other'];

function topic(row) {
  if (row.kind === 'Skill') return 'Skills';
  if (/^Project · /iu.test(row.title)) return 'Projects';
  if (/^(?:Name|Role|Location|Workplace|About me|Time ?zone|Job title|Team|Company) · /iu.test(row.title)) return 'About';
  if (/^(?:Decision|Reason|Rationale|Requirement) · /iu.test(row.title)) return 'Decisions';
  if (row.kind === 'Preference') return 'Preferences';
  if (row.kind === 'Workflow') return 'Workflows';
  if (row.kind === 'Fact') return 'Facts';
  return 'Other';
}

const words = title => title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Keep explicit projects and nearby decisions together. A title mention is
// a browsing aid only. Never turn it into an edge or a saved relationship.
export function mapOverview(memories) {
  const rows = memories.filter(highlight).map(caption);
  const projects = new Map(), names = new Map();
  for (const row of rows) {
    if (topic(row) !== 'Projects') continue;
    const name = row.title.split(' · ')[1].trim();
    projects.set(row.id, row);
    if (name.length >= 3 && !name.endsWith('…')) {
      const key = words(name).join(' ');
      // An ambiguous name can identify the Projects topic, but it can't
      // establish which of two similarly named projects the author meant.
      names.set(key, names.has(key) ? null : row.id);
    }
  }
  function projectMatches(row) {
    const matches = new Set();
    for (const edge of row.links ?? []) {
      const id = edge.from === row.id ? edge.to : edge.from;
      if (projects.get(id)?.links?.some(link =>
        link.from === edge.from && link.to === edge.to && link.type === edge.type)) matches.add(id);
    }
    if (projects.has(row.id)) return matches;
    const tokens = words(row.title);
    // Check short phrases without scanning every project for each title.
    for (let i = 0; i < tokens.length; i++) {
      for (let n = 1; n <= 5 && n + i <= tokens.length; n++) {
        const id = names.get(tokens.slice(i, i + n).join(' '));
        if (id !== undefined) matches.add(id);
      }
    }
    return matches;
  }
  const groups = new Map();
  const add = (label, row) => {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  };
  for (const row of rows) {
    const category = topic(row);
    add(category, row);
    if (category === 'Projects') add('project-' + row.id, row);
    if (projects.size) {
      const matches = projectMatches(row);
      if (matches.size && category !== 'Projects') add('Projects', row);
      for (const id of matches) if (id !== null) add('project-' + id, row);
    }
  }
  const choices = topics.filter(key => groups.has(key) && groups.get(key).length < rows.length);
  const projectChoices = projects.size < 2 ? [] : [...projects.values()]
    .sort((a, b) => a.title.localeCompare(b.title)).map(row => ['project-' + row.id, row.title]);
  return { rows, groups, choices, projectChoices };
}

// Display each note once. Put immediate neighbors under their topic's
// anchor, then show all remaining edges as named links across branches.
// The graph already excludes unconfirmed or filtered-out relationships.
export function mapSections({ nodes, edges }) {
  const entries = new Map(nodes.map(({ row }) => [row, { row, category: topic(row), branches: [], links: [] }]));
  const adjacent = new Map(nodes.map(({ row }) => [row, []]));
  for (const { from, to, edge } of edges) {
    adjacent.get(from.row).push({ edge, peer: entries.get(to.row) });
    adjacent.get(to.row).push({ edge, peer: entries.get(from.row) });
  }
  const sections = [], placed = new Set(), used = new Set();
  for (const category of topics) {
    const roots = [];
    const items = [...entries.values()].filter(entry => entry.category === category);
    if (category === 'About') {
      const named = item => /^Name · /iu.test(item.row.title);
      items.sort((a, b) => Number(named(b)) - Number(named(a)));
    }
    for (const entry of items) {
      if (placed.has(entry)) continue;
      placed.add(entry);
      roots.push(entry);
      for (const { edge, peer } of adjacent.get(entry.row)) {
        if (placed.has(peer)) continue;
        // Keep each project a distinct root, with its own decisions and
        // workflows directly underneath. About has already been placed.
        if (category === 'Projects' ? peer.category === 'Projects' : peer.category !== category) continue;
        placed.add(peer);
        used.add(edge);
        entry.branches.push({ edge, peer });
      }
    }
    if (roots.length) sections.push({ category, roots });
  }
  for (const { from, to, edge } of edges) {
    if (!used.has(edge)) entries.get(from.row).links.push({ edge, row: to.row });
  }
  return sections;
}

export function mapSources(memories, resources) {
  const byId = new Map(memories.map(row => [row.id, caption(row).title]));
  // Label an otherwise generic session by its linked note. The Files
  // library keeps the original source title and timestamp for lookup.
  return { ...resources, conversations: resources.conversations.map(thread => {
    const match = /^(Codex|Claude Code) session(?: · [\d:T-]+Z)?$/u.exec(thread.title);
    if (!match) return thread;
    for (const message of thread.messages) for (const id of message.memoryIds) {
      const title = byId.get(id);
      if (title) return { ...thread, title: title + ' · ' + match[1] };
    }
    return thread;
  }) };
}
