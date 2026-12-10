import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { StashNotes } from '../src/stash-notes.js';
import { recallNotes, recallQuestions } from '../scripts/recall-examples.mjs';

test('native Stash migrates legacy notes, preserves arbitrary Markdown, history, profile isolation and revocation', async t => {
  const dir = mkdtempSync('/tmp/memrize-notes-');
  let notes, restoredNotes;
  t.after(() => {
    try { for (const item of [notes, restoredNotes]) if (item) item.run(['daemon', 'stop']); } finally {
      for (const item of [notes, restoredNotes]) if (item) rmSync(item.env.STASH_CONTROL_ROOT, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const sock = createServer();
  try {
    await new Promise((resolve, reject) => sock.once('error', reject).listen(join(dir, 'probe.sock'), resolve));
    await new Promise(resolve => sock.close(resolve));
  } catch (error) {
    if (error.code === 'EPERM' && !process.env.MEMRIZE_REQUIRE_NATIVE_TEST) return t.skip('Unix sockets unavailable in this sandbox');
    throw error;
  }
  const path = join(dir, 'old.sqlite');
  let store = new Store(path);
  const now = Date.now();
  store.initialInvite('qa@example.test', 'hash', now, now + 60000);
  const user = store.acceptInvite('hash', 'hash', 'session', now, now + 60000);
  const [work, personal] = store.profiles(user.id);
  const input = { title: '工具', body: 'Use pnpm.\n\n## Custom heading\n```sh\ntrue\n```\n🐈', kind: 'Workflow' };
  const original = store.createMemory(work.id, input, 'user', user.email, now);
  store.close();
  notes = new StashNotes(join(dir, 'stash'));
  store = new Store(path, notes);
  try {
    let row = store.db.prepare('SELECT body, stash_ref FROM memories WHERE id = ?').get(original.id);
    assert.equal(row.body, '');
    assert.equal(notes.read(work.id, row.stash_ref), input.body);
    assert.equal(store.memory(personal.id, original.id), undefined);
    assert.equal(store.listMemories(work.id, { query: 'pnpm', limit: 10, offset: 0 }).items[0].id, original.id);
    const { id: agentId } = store.createGrant(work.id, { permission: 'edit', label: 'QA' }, 'agent', now, now + 60000);
    const edited = store.editAgentMemory('agent', original.id, { ...input, body: 'Use bun.', version: 1 });
    assert.equal(edited.version, 2);
    assert.equal(store.history(work.id, original.id)[1].body, input.body);
    assert.equal(store.exportPage(work.id).items[0].body, 'Use bun.');
    store.revokeGrant(user.id, agentId, now);
    assert.equal(store.createAgentMemory('agent', input), null);
    store.close();
    // Copy a stopped workspace while its on-demand Stash daemon is still live.
    const restoredDir = join(dir, 'restored copy');
    mkdirSync(restoredDir);
    const restoredDb = join(restoredDir, 'old.sqlite');
    cpSync(path, restoredDb);
    cpSync(notes.root, join(restoredDir, 'stash'), { recursive: true });
    store = new Store(path, new StashNotes(join(dir, 'stash')));
    restoredNotes = new StashNotes(join(restoredDir, 'stash'));
    const restored = new Store(restoredDb, restoredNotes);
    try {
      assert.equal(restored.memory(work.id, original.id).body, 'Use bun.');
      assert.equal(restored.history(work.id, original.id)[1].body, input.body);
      const originalFiles = () => readdirSync(join(notes.mount(work.id), 'local', 'memories')).sort();
      const before = originalFiles();
      const added = restored.createMemory(work.id, { ...input, body: 'A decision saved after restore.' }, 'user', 'QA', now);
      assert.equal(restored.memory(work.id, added.id).body, 'A decision saved after restore.');
      assert.deepEqual(originalFiles(), before);
    } finally { restored.close(); }
    assert.equal(store.memory(work.id, original.id).body, 'Use bun.');
    store.createMemory(work.id, input, 'user', 'QA', now);
    assert.equal(store.deleteMemory(work.id, original.id), true);
    assert.throws(() => notes.read(work.id, row.stash_ref), { code: 'ENOENT' });
    for (const [title, body] of recallNotes) {
      store.createMemory(personal.id, { title, body, kind: 'Fact' }, 'user', 'QA', Date.now());
    }
    for (const [query, expected] of recallQuestions) {
      assert.equal(store.listMemories(personal.id, { query, limit: 3, offset: 0 }).items[0]?.title, expected, query);
    }
  } finally { store.close(); }
});
