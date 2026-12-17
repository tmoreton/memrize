import { createHash } from 'node:crypto';
import { z } from 'zod';
import { markdownPath, titleFromBody } from '../public/memory-text.js';
import { memoryInput } from './contracts.js';
import { stableId } from './workspace-records.js';

export const markdownNoteInput = z.strictObject({
  source: z.string().trim().min(1).max(120),
  path: z.string().refine(markdownPath),
  body: memoryInput.shape.body,
});

// The cursor survives deletion. Importing an old folder cannot resurrect a removed memory.
export async function importMarkdownNote(store, profile, { source, path, body }, editor, now) {
  const newId = stableId(['markdown-note', profile, source, path]);
  // A previously imported file may have a tombstone even if its note is gone.
  const legacyId = stableId(['stash-note', profile, source, path]);
  const digest = createHash('sha256').update(body).digest('hex');
  const heading = /^#[ \t]+(.+)$/mu.exec(body)?.[1].trim();
  const title = titleFromBody(heading || path.split('/').pop().slice(0, -3));
  const input = memoryInput.parse({ title, body, kind: 'Note' });
  for (let tries = 0; tries < 3; tries++) {
    const cursor = await store.markdownCursor(profile, newId, legacyId);
    const id = cursor?.id ?? newId;
    if (cursor?.digest === digest) return 'unchanged';
    if (cursor) {
      const memory = await store.memory(profile, id);
      if (!memory || memory.version !== cursor.version) return 'preserved';
    }
    if (await store.writeMarkdownNote(profile, id, input, editor, now, digest, cursor)) return cursor ? 'updated' : 'added';
  }
  return 'preserved';
}
