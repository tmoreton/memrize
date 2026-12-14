import { z } from 'zod';
import { candidate } from './auto-save.js';
import { id } from './contracts.js';
import { neighborIds } from './graph-storage.js';
import { changeGraph, keywords } from './memory-graph.js';
import { stableId, summarizeMemory } from './workspace-records.js';
import { durableHistory } from '../public/history-read.js';
import { isSyncedHistory, titleFromBody } from '../public/memory-text.js';
import { propose, reviewIndex } from '../public/review-index.js';

export const reviewInput = z.strictObject({
  key: z.string().max(73).refine(key => key.split('.').every(value => id.safeParse(value).success)),
  action: z.enum(['archive', 'related_to', 'contradicts', 'supersedes']), from: id, to: id.optional(),
}).refine(({ action, from, to }) => action === 'archive' ? !to : to && from !== to);

function pastDate(text) {
  const dates = text.matchAll(/\b(?:expires?|valid (?:through|until)|deadline(?: is)?|ends?)(?: on)?[: ]+([0-9]{4}-[0-9]{2}-[0-9]{2})\b/giu);
  for (const [, date] of dates) {
    if (Date.parse(date) + 86400000 <= Date.now() && new Date(date).toISOString().slice(0, 10) === date) return date;
  }
}

function inspect(memory) {
  const { id, title, preview, kind, updatedAt, createdAt, version, status = 'active' } = summarizeMemory(memory);
  const fact = candidate(memory.body);
  return {
    snippet: { id, title, preview, updatedAt },
    signature: stableId([id, createdAt, version, updatedAt, status, title, memory.body]),
    content: stableId([memory.body.toLowerCase().replace(/\s+/gu, ' ').trim()]),
    title: [...keywords(title)], terms: [...keywords(title + ' ' + preview)].filter(term => term.length >= 4).slice(0, 16),
    neighbors: neighborIds(memory), status, kind,
    fact: fact && { subject: fact.subject, value: stableId([fact.value]) },
    expired: kind === 'Note' ? undefined : pastDate(title + ' ' + memory.body),
    temporary: isSyncedHistory(memory) && title === titleFromBody(memory.body) && !durableHistory(memory.body),
  };
}

// The dashboard requests the next cursor only while its review dialog is open.
export async function reviewPage(store, profile, after) {
  const { items, next } = await store.exportPage(profile, after);
  return { items: items.map(inspect), next };
}

// Keep the automatic badge inexpensive. An explicit review continues through
// every page in the browser without keeping profile data in a server cache.
export async function reviewQueue(store, profile, offset = 0, quick = false) {
  const index = reviewIndex();
  let cursor;
  for (let page = 0; page < (quick ? 1 : 4); page++) {
    const { items, next } = await reviewPage(store, profile, cursor);
    items.forEach(index.add);
    cursor = next;
    if (!cursor) break;
  }
  const { notes, proposals, limited } = index.results();
  return { examined: notes.size, more: Boolean(cursor || limited), proposals: proposals.slice(offset, offset + 80),
    next: proposals.length > offset + 80 ? offset + 80 : null };
}

// Re-evaluate on the exact rows changeGraph will conditionally update. This
// closes both the human review window and a concurrent edit during commit.
export function approveReview(store, profile, { action, key, from, to }) {
  const input = action === 'archive' ? { action: 'status', status: 'archived' } : { action: 'link', type: action, from, to };
  return changeGraph(store, profile, from, input, undefined, (source, target) => {
    const suggestion = propose(inspect(source), target && inspect(target));
    return suggestion?.key === key && (['archive', 'related_to'].includes(action) || suggestion.conflict
      || (action === 'supersedes' && suggestion.category === 'duplicate'));
  });
}
