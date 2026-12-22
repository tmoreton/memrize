import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { importMarkdownNote } from '../src/markdown-import.js';
import { stableId } from '../src/workspace-records.js';
import { changeTrash, removeMemory } from '../src/trash.js';
import { recallNotes, recallQuestions } from '../scripts/recall-examples.mjs';

test('indexed SQLite recall filters candidates and stays consistent across edits, rollback, upgrades and deletes', t => {
  const dir = mkdtempSync('/tmp/memrize-index-');
  const path = join(dir, 'test.sqlite');
  let store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  store.initialInvite('qa@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work, privateProfile] = store.profiles(owner.id);
  const save = (profile, title, body) => store.createMemory(profile.id, { title, body, kind: 'Fact' }, 'user', 'QA', now);
  const search = (query, kind) =>
    store.listMemories(work.id, { query, kind, offset: 0, limit: 1 }).items.map(row => row.id);
  store.transaction(() => {
    for (let i = 0; i < 999; i++) save(work, 'Project ' + i, 'Routine notes.');
  });
  const original = save(work, 'Project Café', 'New members attend orientation.');
  save(privateProfile, 'Project Café', 'Elaborate private orientation.');
  for (const query of ['Project Cafe', 'orient', 'Who gets new members started?']) {
    assert.deepEqual(search(query), [original.id], query);
  }
  assert.deepEqual(search('project zebra'), []);
  assert.deepEqual(search('orientation', 'Workflow'), []);
  const edit = () => store.editMemory(work.id, original.id, { ...original, body: 'Flights depart from Oslo.' }, now, 'QA');
  assert.throws(() => store.transaction(() => { edit(); throw new Error('cancel'); }), /cancel/u);
  assert.deepEqual(search('orientation'), [original.id]);
  assert.deepEqual(search('Oslo'), []);
  edit();
  assert.deepEqual(search('orientation'), []);
  assert.deepEqual(search('Oslo'), [original.id]);
  // Simulate an existing inline workspace created before the keyword table.
  store.db.exec('DROP TRIGGER memory_keywords_insert; DROP TRIGGER memory_keywords_update; DROP TABLE memory_keywords');
  store.close();
  store = new Store(path);
  assert.deepEqual(search('Oslo'), [original.id]);
  store.close();
  store = new Store(path);
  assert.equal(store.db.prepare('SELECT count(DISTINCT memory_id) AS n FROM memory_keywords').get().n, 1001);
  assert.equal(store.deleteMemory(work.id, original.id), true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_keywords WHERE memory_id = ?').get(original.id).n, 0);
  assert.deepEqual(search('Oslo'), []);
});

function workspace(t) {
  const dir = mkdtempSync('/tmp/memrize-notes-');
  const path = join(dir, 'notes.sqlite');
  let store = new Store(path);
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  store.initialInvite('qa@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work, personal] = store.profiles(owner.id);
  const close = () => { store?.close(); store = null; };
  const reopen = () => {
    close();
    store = new Store(path);
    return store;
  };
  return { store, path, owner, work, personal, now, close, reopen };
}

const markdown = 'Use pnpm.\n\n## Custom heading\n```sh\ntrue\n```\n> a quote\n👩‍💻';
const input = { title: '工具', body: markdown, kind: 'Workflow' };

test('older keyword tables gain character pairs without editing notes on reopen', t => {
  const { store, work, now, reopen } = workspace(t);
  const row = store.createMemory(work.id, { ...input, body: '明日は京都に行く' }, 'user', 'QA', now);
  store.db.exec('PRAGMA user_version = 0; DELETE FROM memory_keywords;');
  store.db.prepare('INSERT INTO memory_keywords VALUES (?, ?, ?)').run(work.id, 0, row.id);
  const search = db => db.listMemories(work.id, { query: '京都', limit: 1, offset: 0 }).items.map(m => m.id);
  assert.deepEqual(search(store), []);
  const updated = reopen();
  assert.deepEqual(search(updated), [row.id]);
  assert.deepEqual(updated.memory(work.id, row.id), row);
  assert.deepEqual(search(reopen()), [row.id]);
});

test('SQLite alone stores Markdown, revisions and current recall, with profile and grant checks', async t => {
  const { store, path, owner, work, personal, now, reopen } = workspace(t);
  const original = store.createMemory(work.id, input, 'user', owner.email, now);
  assert.equal(store.db.prepare('SELECT body FROM memories WHERE id = ?').get(original.id).body, markdown);
  assert.equal(store.memory(personal.id, original.id), undefined);
  const agent = store.createGrant(work.id, { permission: 'edit', label: 'QA' }, 'agent', now, now + 60000);
  const edited = store.editAgentMemory('agent', original.id, { ...input, body: 'Use bun.', version: 1 });
  assert.equal(edited.version, 2);
  store.revokeGrant(owner.id, agent.id, now);
  const next = reopen();
  assert.equal(next.createAgentMemory('agent', input), null);
  assert.equal(next.history(work.id, original.id)[1].body, markdown);
  assert.equal(next.exportPage(work.id).items[0].body, 'Use bun.');
  const search = query => next.listMemories(work.id, { query, limit: 1, offset: 0 }).items;
  assert.deepEqual(search('pnpm'), []);
  const trashed = await removeMemory(next, work.id, original.id, { version: 2, createdAt: now, graphVersion: 0 });
  assert.deepEqual(search('bun'), []);
  await changeTrash(next, work.id, { action: 'restore', id: trashed.id });
  assert.equal(search('bun')[0].id, original.id);
  assert.equal(next.history(work.id, original.id)[1].body, markdown);
  for (const [title, body] of recallNotes) {
    next.createMemory(personal.id, { title, body, kind: 'Fact' }, 'user', 'QA', Date.now());
  }
  for (const [query, expected] of recallQuestions) {
    assert.equal(next.listMemories(personal.id, { query, limit: 3, offset: 0 }).items[0]?.title, expected, query);
  }
  assert.equal(existsSync(path + '.stash'), false);
});

// Recreate the previous on-disk format without installing any external software.
async function oldWorkspace(t) {
  const result = workspace(t);
  const { store, path, owner, work, personal, now } = result;
  const note = { source: 'mac', path: 'session/plan.md', body: markdown };
  const id = stableId(['stash-note', work.id, note.source, note.path]);
  const original = store.createMemory(work.id, input, 'user', owner.email, now, id);
  store.db.prepare('INSERT INTO markdown_imports VALUES (?, ?, ?, 1)')
    .run(work.id, id, createHash('sha256').update(markdown).digest('hex'));
  const draft = store.createMemory(personal.id, input, 'user', owner.email, now);
  for (const row of [original, draft]) {
    const profile = row === original ? work.id : personal.id;
    store.editMemory(profile, row.id, { ...row, body: 'Second revision' }, now + 1, owner.email);
    store.editMemory(profile, row.id, { ...row, body: 'Current ' + row.id, version: 2 }, now + 2, owner.email);
  }
  const expected = store.history(work.id, original.id);
  const draftHistory = store.history(personal.id, draft.id);
  const trash = await removeMemory(store, personal.id, draft.id, { version: 3, createdAt: now, graphVersion: 0 });
  const db = store.db;
  db.exec(`DROP TRIGGER memory_keywords_insert;
    DROP TRIGGER memory_keywords_update;
    DROP TABLE memory_keywords;
    ALTER TABLE markdown_imports RENAME TO stash_imports;
    ALTER TABLE memories ADD COLUMN stash_ref TEXT;
    CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, content='memories', content_rowid='rowid');`);
  const folder = profile => join(path + '.stash', 'profiles', profile, 'local', 'memories');
  const file = (profile, id) => join(folder(profile), 'memrize-' + id + '.md');
  const write = (profile, body) => {
    const ref = randomUUID();
    mkdirSync(folder(profile), { recursive: true });
    writeFileSync(file(profile, ref), '# Title\n## Key facts\n> ' + body.replaceAll('\n', '\n> ') + '\n<!-- end of memory -->\n');
    return ref;
  };
  const oldHistory = (profile, history) => {
    const { body, ...version } = history[2];
    return JSON.stringify([history[1], { ...version, stashRef: write(profile, body) }]);
  };
  const ref = write(work.id, expected[0].body);
  db.prepare("UPDATE memories SET stash_ref = ?, body = '', history = ? WHERE id = ?")
    .run(ref, oldHistory(work.id, expected), original.id);
  const entry = JSON.parse(db.prepare('SELECT entry FROM memory_trash').get().entry);
  Object.assign(entry.memory, { body: '', stash_ref: write(personal.id, draftHistory[0].body),
    history: oldHistory(personal.id, draftHistory) });
  const prior = file(personal.id, JSON.parse(entry.memory.history)[1].stashRef);
  db.prepare('UPDATE memory_trash SET entry = ?').run(JSON.stringify(entry));
  db.exec(`CREATE TABLE stash_keywords (memory_id TEXT);
    CREATE TRIGGER stash_keywords_update AFTER UPDATE ON memories BEGIN SELECT stash_signatures(new.title, new.stash_ref); END;
    CREATE TRIGGER memory_update AFTER UPDATE ON memories BEGIN SELECT raise(ABORT, 'old index'); END;`);
  result.close();
  return { ...result, original, trash, draft, draftHistory, expected, note, prior, current: file(work.id, ref) };
}

test('one upgrade preserves live and trashed revisions, mixed inline history and import cursors across restarts', async t => {
  const { reopen, path, work, personal, original, draft, expected, draftHistory, trash, note, current } = await oldWorkspace(t);
  const before = readFileSync(current);
  const store = reopen();
  assert.deepEqual(store.history(work.id, original.id), expected);
  assert.equal(store.memory(personal.id, original.id), undefined);
  assert.ok(!store.db.prepare('PRAGMA table_info(memories)').all().some(c => c.name === 'stash_ref'));
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'stash_%' OR name LIKE 'memory_fts%'").get().n, 0);
  assert.equal(await importMarkdownNote(store, work.id, note, 'QA', Date.now()), 'unchanged');
  assert.equal(await importMarkdownNote(store, work.id, { ...note, body: 'External edit' }, 'QA', Date.now()), 'preserved');
  assert.deepEqual(readFileSync(current), before);
  renameSync(path + '.stash', path + '.offline');
  const next = reopen();
  assert.deepEqual(next.history(work.id, original.id), expected);
  await changeTrash(next, personal.id, { action: 'restore', id: trash.id });
  assert.deepEqual(next.history(personal.id, draft.id), draftHistory);
  assert.equal(next.listMemories(personal.id, { query: 'current', limit: 1, offset: 0 }).items[0].id, draft.id);
  assert.equal(existsSync(path + '.stash'), false);
});

test('missing, malformed or linked revisions fail closed, even in Trash, and allow a clean retry', async t => {
  const { reopen, path, work, original, expected, prior } = await oldWorkspace(t);
  renameSync(prior, prior + '.copy');
  function verifyRollback() {
    assert.throws(reopen, /Local upgrade stopped/u);
    const db = new DatabaseSync(path);
    try {
      assert.equal(db.prepare('SELECT body FROM memories WHERE id = ? AND stash_ref IS NOT NULL').get(original.id).body, '');
      assert.equal(db.prepare('SELECT count(*) n FROM stash_imports').get().n, 1);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'stash_keywords_update'").get());
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts'").get());
    } finally { db.close(); }
  }
  verifyRollback();
  writeFileSync(prior, 'unrecognized text');
  verifyRollback();
  rmSync(prior);
  symlinkSync(prior + '.copy', prior);
  verifyRollback();
  rmSync(prior);
  renameSync(prior + '.copy', prior);
  assert.deepEqual(reopen().history(work.id, original.id), expected);
});
