import { z } from 'zod';
import { desktopProfile, id, memoryStatus } from './contracts.js';
import { library } from './files.js';

export const workspaceOutput = z.strictObject({
  profile: desktopProfile,
  results: z.array(z.strictObject({
    kind: z.enum(['Memory', 'File', 'Conversation']), id, title: z.string(), excerpt: z.string(),
    updatedAt: z.number(), version: z.number().int().optional(), messageId: id.optional(),
    location: z.string().optional(), status: memoryStatus.optional(),
  })),
});

// Call only with an owner session or an explicitly file-enabled connection.
// Interleave by rank so independent search engines cannot dominate by scale.
export async function searchWorkspace(store, profile, { query, limit, resourcesOnly = false }) {
  const api = library(store, profile.id);
  // Keep a single in-flight embedding scoped to this query. The file search
  // timeout may abandon its wait but must not abort the memory search.
  let vector;
  const embedQuery = store.embed && (() => vector ??= Promise.resolve().then(() => store.embed(query)));
  const [notes, files, threads] = await Promise.all([
    resourcesOnly ? { items: [] } : store.listMemories(profile.id, { query, limit, offset: 0, embedQuery }),
    api.files(query, embedQuery), api.conversations(query),
  ]);
  const queues = [
    notes.items.map(({ id, title, preview, updatedAt, status }) =>
      ({ kind: 'Memory', id, title, excerpt: preview, updatedAt, ...(status && { status }) })),
    files.files.map(({ id, name, version, excerpt, location, updatedAt }) =>
      ({ kind: 'File', id, title: name, version, excerpt, location, updatedAt })),
    threads.conversations.flatMap(thread => {
      const hits = thread.messages.filter(message => message.match);
      const { id, title, updatedAt } = thread;
      return (hits.length ? hits : [null]).map(message => ({
        kind: 'Conversation', id, title, updatedAt, excerpt: message?.text ?? thread.source ?? '',
        ...(message && { messageId: message.id, location: message.role }),
      }));
    }),
  ];
  const ranked = queues.flatMap(rows => rows.map((row, i) => ({
    row, score: (row.title.toLowerCase() === query.toLowerCase() ? 2 : 0) + 1 / (i + 1),
  })));
  ranked.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt);
  return workspaceOutput.parse({ profile: desktopProfile.parse(profile), results: ranked.slice(0, limit).map(r => r.row) });
}
