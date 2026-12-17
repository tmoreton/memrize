import assert from 'node:assert/strict';
import test from 'node:test';
import { importMarkdownNote, markdownNoteInput } from '../src/markdown-import.js';
import { Store } from '../src/store.js';

test('Markdown imports update in place, preserve edited or deleted memories and isolate sources, paths and profiles', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('qa@example.test', 'hash', now, now + 60000);
  const owner = store.acceptInvite('hash', 'hash', 'session', now, now + 60000);
  const [work, personal] = store.profiles(owner.id);
  const note = { source: 'mac', path: 'session-one/decisions.md', body: '# Build\n## Decisions\nUse pnpm.' };
  const read = (changes = {}, profile = work.id) => importMarkdownNote(store, profile, markdownNoteInput.parse({ ...note, ...changes }), owner.email, now);
  assert.deepEqual((await Promise.all([read(), read()])).sort(), ['added', 'unchanged']);
  assert.equal(await read(), 'unchanged');
  assert.equal(await read({ body: 'Use npm.' }), 'updated');
  const [memory] = store.exportPage(work.id).items;
  assert.equal(store.history(work.id, memory.id)[1].body, note.body);
  store.editMemory(work.id, memory.id, { ...memory, body: 'edited on dashboard' }, now, owner.email);
  assert.equal(await read({ body: 'external edit' }), 'preserved');
  assert.equal(store.memory(work.id, memory.id).body, 'edited on dashboard');
  store.deleteMemory(work.id, memory.id);
  assert.equal(await read({ body: 'another change' }), 'preserved');
  assert.equal(store.exportPage(work.id).items.length, 0);
  assert.equal(await read({ path: 'session-two/decisions.md' }), 'added');
  assert.equal(await read({ source: 'aws' }), 'added');
  assert.equal(await read({}, personal.id), 'added');
  assert.equal(await read({ path: 'Shared notes/旅行/May plans.MD' }), 'added');
  for (const path of ['../secret.md', 'a/.hidden/data.md', '/absolute.md', 'folder//name.md', 'a/back\\slash.md',
    'notes/hidden.md.txt', 'one/../../file.md', 'folder/memrize-00000000-0000-0000-0000-000000000000.md']) {
    assert.equal(markdownNoteInput.safeParse({ ...note, path }).success, false, path);
  }
  assert.equal(markdownNoteInput.safeParse({ ...note, path: 'memrize-00000000-0000-0000-0000-000000000000.md' }).success, false);
});
