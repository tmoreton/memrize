import { z } from 'zod';
import { candidate } from './auto-save.js';
import { id } from './contracts.js';
import { neighborIds } from './graph-storage.js';
import { changeGraph, keywords } from './memory-graph.js';
import { stableId, summarizeMemory } from './workspace-records.js';

export const reviewInput = z.strictObject({
  key: id, action: z.enum(['archive', 'related_to', 'contradicts', 'supersedes']), from: id, to: id.optional(),
}).refine(({ action, from, to }) => action === 'archive' ? !to : to && from !== to);

function inspect(memory) {
  const { id, title, preview, kind, updatedAt, createdAt, version, status = 'active' } =
    memory.preview === undefined ? summarizeMemory(memory) : memory;
  return {
    snippet: { id, title, preview, updatedAt },
    signature: [id, createdAt, version, updatedAt, status, title, preview],
    title: keywords(title), terms: keywords(title + ' ' + preview), neighbors: new Set(neighborIds(memory)),
    fact: candidate(preview), status, kind,
  };
}

function propose(a, b) {
  if (['archived', 'superseded'].includes(a.status)) return;
  const from = a.snippet;
  if (!b) {
    if (!['Fact', 'Workflow', 'Preference'].includes(a.kind) || a.status !== 'active') return;
    const date = /\b(?:expires?|valid (?:through|until)|deadline(?: is)?|ends?)(?: on)?[: ]+([0-9]{4}-[0-9]{2}-[0-9]{2})\b/iu.exec(from.title + ' ' + from.preview)?.[1];
    if (!date || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date ||
        Date.now() < Date.parse(date) + 86400000) return;
    return { key: stableId([a.signature, date]), from, reason: 'Check the past date ' + date, priority: 50 };
  }
  const to = b.snippet;
  if (['archived', 'superseded'].includes(b.status) || a.neighbors.has(to.id) || b.neighbors.has(from.id)
    || from.updatedAt < to.updatedAt) return;
  const different = a.fact && a.fact.subject === b.fact?.subject && a.fact.value !== b.fact.value;
  const sameTitle = from.title.toLowerCase() === to.title.toLowerCase() && a.title.size > 0;
  const changed = sameTitle && a.kind === b.kind && a.kind !== 'Note' && from.preview !== to.preview;
  const conflict = Boolean(different || changed);
  const common = [...a.terms].filter(term => b.terms.has(term) && term.length >= 4);
  const titleMatch = common.some(term => a.title.has(term) && b.title.has(term));
  if (!conflict && !sameTitle && common.length < (titleMatch ? 2 : 3)) return;
  const reason = different ? 'Different values for ' + a.fact.subject.replaceAll('-', ' ')
    : changed ? 'Same title with different details' : sameTitle ? 'Same title' : 'Both mention ' + common.slice(0, 3).join(', ');
  return { key: stableId([a.signature, b.signature]), from, to, reason, conflict,
    priority: conflict ? 100 : Math.min(40, common.length) + (sameTitle ? 5 : 0) };
}

// Keep the automatic pass bounded. No background writes or model calls.
export async function reviewQueue(store, profile, offset = 0) {
  const { items, nextOffset } = await store.listMemories(profile, { offset: 0, limit: 128, includeLinks: true });
  const notes = items.map(inspect);
  const proposals = [];
  for (const [i, note] of notes.entries()) {
    const expired = propose(note);
    if (expired) proposals.push(expired);
    for (const other of notes.slice(i + 1)) {
      const item = propose(note, other);
      if (item) proposals.push(item);
    }
  }
  proposals.sort((a, b) => b.priority - a.priority);
  return { examined: notes.length, more: nextOffset != null, proposals: proposals.slice(offset, offset + 80),
    next: proposals.length > offset + 80 ? offset + 80 : null };
}

// Re-evaluate on the exact rows changeGraph will conditionally update. This
// closes both the human review window and a concurrent edit during commit.
export function approveReview(store, profile, { action, key, from, to }) {
  const input = action === 'archive' ? { action: 'status', status: 'archived' } : { action: 'link', type: action, from, to };
  return changeGraph(store, profile, from, input, undefined, (source, target) => {
    const suggestion = propose(inspect(source), target && inspect(target));
    return suggestion?.key === key && (['archive', 'related_to'].includes(action) || suggestion.conflict);
  });
}
