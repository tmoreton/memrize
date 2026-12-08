import { createHash } from 'node:crypto';
import { z } from 'zod';
import { memoryInput } from './contracts.js';
import { stableId } from './workspace-records.js';

export const stashNoteInput = z.strictObject({
  mount: z.string().trim().min(1).max(120),
  path: z.string().max(300).regex(/^(?:[\w.-]+\/)?[\w.-]+\.md$/u)
    .refine(path => !path.split('/').some(s => s.startsWith('.')) && !/^memrize-[\da-f-]{36}\.md$/u.test(path)),
  body: memoryInput.shape.body,
});

// The cursor survives deletion. Importing an old folder cannot resurrect a removed memory.
export async function importStashNote(store, profile, { mount, path, body }, editor, now) {
  const id = stableId(['stash-note', profile, mount, path]);
  const digest = createHash('sha256').update(body).digest('hex');
  const title = (/^#\s+(.+)$/mu.exec(body)?.[1] || path.split('/').pop().slice(0, -3)).trim().slice(0, 120);
  const input = { title, body, kind: 'Note' };
  for (let tries = 0; tries < 3; tries++) {
    const cursor = await store.stashCursor(profile, id);
    if (cursor?.digest === digest) return 'unchanged';
    if (cursor) {
      const memory = await store.memory(profile, id);
      if (!memory || memory.version !== cursor.version) return 'preserved';
    }
    if (await store.writeStashNote(profile, id, input, editor, now, digest, cursor)) return cursor ? 'updated' : 'added';
  }
  return 'preserved';
}
