import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { StashNotes } from '../src/stash-notes.js';
import { changeTrash, removeMemory } from '../src/trash.js';
import { recallNotes, recallQuestions } from '../scripts/recall-examples.mjs';

test('indexed Stash search reads only candidates and stays consistent across edits, rollback, upgrades and deletes', t => {
  const dir = mkdtempSync('/tmp/memrize-index-');
  const path = join(dir, 'test.sqlite');
  const data = [];
  let reads = 0;
  const notes = {
    save(profile, body) { return String(data.push({ profile, body })); },
    read(profile, ref) {
      reads++;
      assert.equal(data[ref - 1].profile, profile);
      return data[ref - 1].body;
    },
    sweep() {},
  };
  let store = new Store(path, notes);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  store.initialInvite('qa@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work, privateProfile] = store.profiles(owner.id);
  const save = (profile, title, body) => store.createMemory(profile.id, { title, body, kind: 'Fact' }, 'user', 'QA', now);
  const search = (query, kind) => {
    reads = 0;
    return store.listMemories(work.id, { query, kind, offset: 0, limit: 1 }).items.map(row => row.id);
  };
  store.transaction(() => {
    for (let i = 0; i < 999; i++) save(work, 'Project ' + i, 'Routine notes.');
  });
  const original = save(work, 'Project Café', 'New members attend orientation.');
  save(privateProfile, 'Project Café', 'Elaborate private orientation.');
  for (const query of ['Project Cafe', 'orient', 'Who gets new members started?']) {
    assert.deepEqual(search(query), [original.id], query);
    assert.equal(reads, 1);
  }
  assert.deepEqual(search('project zebra'), []);
  assert.equal(reads, 0);
  assert.deepEqual(search('orientation', 'Workflow'), []);
  assert.equal(reads, 0);
  const edit = () => store.editMemory(work.id, original.id, { ...original, body: 'Flights depart from Oslo.' }, now, 'QA');
  assert.throws(() => store.transaction(() => { edit(); throw new Error('cancel'); }), /cancel/u);
  assert.deepEqual(search('orientation'), [original.id]);
  assert.deepEqual(search('Oslo'), []);
  edit();
  assert.deepEqual(search('orientation'), []);
  assert.equal(reads, 0);
  assert.deepEqual(search('Oslo'), [original.id]);
  // Simulate an existing Stash workspace created before the keyword table.
  store.db.exec('DROP TRIGGER stash_keywords_insert; DROP TRIGGER stash_keywords_update; DROP TABLE stash_keywords');
  store.close();
  reads = 0;
  store = new Store(path, notes);
  assert.equal(reads, 1001);
  assert.deepEqual(search('Oslo'), [original.id]);
  store.close();
  reads = 0;
  store = new Store(path, notes);
  assert.equal(reads, 0);
  assert.equal(store.deleteMemory(work.id, original.id), true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM stash_keywords WHERE memory_id = ?').get(original.id).n, 0);
  assert.deepEqual(search('Oslo'), []);
  assert.equal(reads, 0);
});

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
    assert.equal(store.listMemories(work.id, { query: 'bun', limit: 1, offset: 0 }).items[0].id, original.id);
    assert.deepEqual(store.listMemories(work.id, { query: 'pnpm', limit: 1, offset: 0 }).items, []);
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
    const trashed = await removeMemory(store, work.id, original.id, { version: 2, createdAt: original.createdAt, graphVersion: 0 });
    assert.deepEqual(store.listMemories(work.id, { query: 'bun', limit: 1, offset: 0 }).items, []);
    await changeTrash(store, work.id, { action: 'restore', id: trashed.id });
    assert.equal(store.listMemories(work.id, { query: 'bun', limit: 1, offset: 0 }).items[0].id, original.id);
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
