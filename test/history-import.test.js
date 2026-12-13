import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoStore } from '../src/dynamo-store.js';
import { Store } from '../src/store.js';
import { library } from '../src/files.js';
import { historyImport } from '../src/history-import.js';
import { applyHistory, planHistory, readHistoryFiles } from '../public/history-plan.js';

function local(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('history@example.test', 'invite', now, now + 60000);
  const owner = store.acceptInvite('invite', 'none', 'token', now, now + 60000);
  const [profile, other] = store.profiles(owner.id);
  return { store, profile, other };
}

const date = '2022-07-03T04:05:06Z';
const when = Date.parse(date);
const chat = JSON.stringify([{ uuid: 'archive', name: 'Earlier discussion', chat_messages: [
  { uuid: 'u', sender: 'human', text: 'I prefer dark mode.', created_at: date, attachments: [{ file_name: 'Palette.txt' }] },
  { uuid: 'a', sender: 'assistant', text: 'Theme recorded.', created_at: date },
  { uuid: 'b', sender: 'human', text: 'I now prefer light mode.', created_at: '2023-01-01T00:00:00Z' },
  { uuid: 'c', sender: 'human', text: 'My password is pretend.', created_at: date },
  { uuid: 'd', sender: 'assistant', text: 'Private answer.', created_at: date },
] }]);

// Small, single-entry ZIP with a deflated UTF-8 conversation file.
function archive(name = 'export/conversations.json', size = Buffer.byteLength(chat), checksum = crc32(chat)) {
  const bytes = deflateRawSync(chat);
  const local = Buffer.alloc(30), directory = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(bytes.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(name.length, 26);
  directory.writeUInt32LE(0x02014b50);
  local.copy(directory, 6, 4);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + bytes.length, 16);
  return new File([local, name, bytes, directory, name, end], 'data.zip');
}

test('ZIP review keeps sensitive turns, conflicts, links and attachments off by default', async () => {
  const plan = planHistory(await readHistoryFiles([archive(), new File(['Palette'], 'Palette.txt')]), 'files');
  assert.deepEqual(plan.threads[0].messages.map(m => m.selected), [true, true, true, false, false]);
  assert.equal(plan.notes.some(n => n.selected), false);
  assert.equal(plan.links[0].type, 'supersedes');
  assert.equal(plan.links[0].selected, false);
  assert.equal(plan.threads[0].messages[0].files[0].selected, false);
  const posts = [];
  await applyHistory(plan, async data => { posts.push(data); return { added: 3 }; });
  assert.deepEqual(posts.map(p => p.action), ['messages']);
  assert.doesNotMatch(JSON.stringify(posts), /password|Private answer|Palette|archive/iu);
  for (const bad of [archive('../conversations.json'), archive('conversations.json', 10), archive('conversations.json', 1e9),
    archive('conversations.json', undefined, 123), new File(['no'], 'broken.zip')]) await assert.rejects(readHistoryFiles([bad]));
});

test('the public Orchard samples require review and preserve the old decision for historical searches', async t => {
  const { store, profile } = local(t);
  const files = await Promise.all(['orchard-claude-code.jsonl', 'orchard-codex.jsonl'].map(async name =>
    new File([await readFile(new URL('../public/' + name, import.meta.url))], name)));
  const plan = planHistory(await readHistoryFiles(files), 'memories');
  assert.deepEqual(plan.notes.map(n => n.selected), [false, false]);
  assert.deepEqual(plan.links.map(link => [link.type, link.selected]), [['supersedes', false]]);
  for (const note of plan.notes) note.selected = true;
  plan.links[0].selected = true;
  const counts = await applyHistory(plan, data => historyImport(store, profile, data));
  assert.deepEqual(counts, { notes: 2, links: 1, messages: 0, files: 0, skipped: 0 });
  const search = query => store.listMemories(profile.id, { query, limit: 10, offset: 0 }).items;
  const current = search('Which database does the Orchard pilot use?');
  assert.equal(current.length, 1);
  assert.match(current[0].preview, /Postgres/u);
  const previous = search('Previous Orchard pilot database');
  assert.equal(previous.length, 2);
  const old = previous.find(note => note.status === 'superseded');
  assert.match(store.memory(profile.id, old.id).body, /SQLite/u);
});

async function verifyImport(store, profile, other) {
  const threads = await readHistoryFiles([archive(), new File(['Palette'], 'Palette.txt')]);
  const plan = planHistory(threads, 'conversations');
  const send = payload => historyImport(store, profile, payload);
  for (const n of plan.notes) n.selected = n.kind === 'Preference';
  plan.links[0].selected = true;
  const first = await applyHistory(plan, send);
  assert.deepEqual(first, { notes: 2, links: 1, messages: 3, files: 0, skipped: 0 });
  const api = library(store, profile.id);
  const [thread] = (await api.conversations()).conversations;
  const origin = thread.messages[0];
  assert.equal(origin.createdAt, when);
  assert.equal(origin.files.length, 0);
  const old = await store.memory(profile.id, origin.memoryIds[0], true);
  assert.equal(old.createdAt, when);
  assert.match(old.sourceLabel, /Claude/);
  assert.equal(old.status, 'superseded');
  assert.equal(old.links[0].type, 'supersedes');
  assert.ok(!await store.memory(other.id, old.id));
  plan.mode = 'files';
  plan.threads[0].messages[0].files[0].selected = true;
  const later = await applyHistory(plan, send);
  assert.deepEqual([later.files, later.notes, later.messages, later.links], [1, 0, 0, 0]);
  const saved = (await api.conversation(thread.id)).conversation;
  assert.equal(saved.messages.length, 3);
  const attachment = saved.messages[0].files[0];
  assert.equal(attachment.version, 1);
  const [file] = (await api.files()).files;
  assert.equal(file.id, attachment.id);
  assert.equal(file.createdAt, when);
  const newer = thread.messages[2].memoryIds[0];
  await store.editMemory(profile.id, newer, { version: 1, kind: 'Preference', title: 'Manual edit', body: 'New choice' }, Date.now(), 'Owner');
  await store.deleteMemory(profile.id, old.id);
  await api.removeFile(file.id);
  await api.removeConversation(thread.id);
  const retry = await applyHistory(plan, send);
  assert.equal(retry.notes + retry.messages + retry.files + retry.links, 0);
  assert.equal((await store.memory(profile.id, newer)).body, 'New choice');
  assert.ok(!await store.memory(profile.id, old.id));
  assert.deepEqual((await api.conversations()).conversations, []);
  assert.deepEqual((await api.files()).files, []);
}

test('SQLite preserves historical attribution, approvals, late attachments, edits and deletions', async t => {
  const { store, profile, other } = local(t);
  await verifyImport(store, profile, other);
});

test('message splitting, bounded conversation pages and resuming a partially committed import', async t => {
  const { store, profile } = local(t);
  const messages = Array.from({ length: 101 }, (_, i) => ({ role: 'user', key: String(i),
    text: i === 0 ? '☀'.repeat(7999) + '🌊 complete' : 'Summary ' + i, at: when, files: [] }));
  const plan = planHistory([{ provider: 'Codex', key: 'session', title: 'Large session', messages }], 'conversations');
  const send = payload => historyImport(store, profile, payload);
  let active = true;
  await assert.rejects(applyHistory(plan, async payload => { active = false; return send(payload); }, { active: () => active }), /stopped/);
  assert.equal((await applyHistory(plan, send)).messages, 82);
  const api = library(store, profile.id);
  const { conversations } = await api.conversations();
  assert.equal(conversations.length, 2);
  assert.equal(conversations.reduce((sum, c) => sum + c.messages.length, 0), 102);
  const first = conversations.find(c => c.messages[0].text.startsWith('☀'));
  const full = (await api.conversation(first.id)).conversation;
  assert.equal(full.messages[0].text + full.messages[1].text, messages[0].text);
  assert.equal((await applyHistory(plan, send)).messages, 0);
});

test('sync cannot approve replacements, exceed its profile or save flagged text', async t => {
  const { store, profile, other } = local(t);
  const grant = store.createGrant(profile.id, { label: 'History', permission: 'write' }, 'token', Date.now(), Date.now() + 60000);
  const note = { title: 'Home', kind: 'Fact', body: 'I live in Miami.', provider: 'Claude Code', at: when };
  const save = (body, target = profile) => historyImport(store, target, { action: 'notes', notes: [{ ...note, body }] }, grant);
  await assert.rejects(save(note.body, other), { status: 403 });
  await assert.rejects(save('My password is a synthetic example.'), { status: 403 });
  assert.equal((await save(note.body)).added, 1);
  assert.equal((await save('I live in Seattle.')).added, 0);
  await assert.rejects(historyImport(store, profile, { action: 'link', from: randomUUID(), to: randomUUID(), type: 'supersedes' }, grant), { status: 403 });
});

const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('hosted history receipts, original timestamps, relationships and deletion survive a retry', { skip: !endpoint }, async t => {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1', endpoint,
    credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } }));
  const table = 'memrize-local-' + randomUUID();
  await db.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
  t.after(async () => {
    await db.send(new DeleteTableCommand({ TableName: table }));
    db.destroy();
  });
  const store = new DynamoStore(db, table, randomUUID(), async () => [1, 0]);
  store.fileStorage = { bucket: 'fixture', client: { send: async () => ({ VersionId: 'test' }) } };
  await store.ensureProfiles();
  const [profile, other] = await store.profiles(store.userId);
  await verifyImport(store, profile, other);
});
