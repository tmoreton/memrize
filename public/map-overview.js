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

function topic(row) {
  if (/^Project · /iu.test(row.title)) return 'Projects';
  if (/^(?:Name|Role|Location|Workplace|About me|Time ?zone|Job title|Team|Company) · /iu.test(row.title)) return 'About';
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
  const projects = new Set(), names = new Set();
  for (const row of rows) {
    if (topic(row) !== 'Projects') continue;
    projects.add(row.id);
    const name = row.title.split(' · ')[1].trim();
    if (name.length >= 3 && !name.endsWith('…')) names.add(words(name).join(' '));
  }
  function mentionsProject(title) {
    const tokens = words(title);
    // Check short phrases without scanning every project for each title.
    for (let i = 0; i < tokens.length; i++) {
      for (let n = 1; n <= 5 && n + i <= tokens.length; n++) {
        if (names.has(tokens.slice(i, i + n).join(' '))) return true;
      }
    }
    return false;
  }
  const groups = new Map();
  const add = (label, row) => {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  };
  for (const row of rows) {
    const category = topic(row);
    add(category, row);
    if (category !== 'Projects' && projects.size) {
      const linked = row.links?.some(edge => projects.has(edge.from) || projects.has(edge.to));
      if (linked || mentionsProject(row.title)) add('Projects', row);
    }
  }
  const choices = ['About', 'Projects', 'Preferences', 'Workflows', 'Facts', 'Other']
    .filter(key => groups.has(key) && groups.get(key).length < rows.length);
  return { rows, groups, choices };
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
