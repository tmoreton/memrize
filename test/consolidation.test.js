import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { library } from '../src/files.js';
import { records, digest } from '../src/file-storage.js';
import { historyImport } from '../src/history-import.js';
import { organizer, runConsolidation } from '../src/consolidation.js';
import { localSweep } from '../src/local-organizer.js';
import { sweep } from '../src/consolidation-worker.js';
import { mapOverview } from '../public/map-overview.js';
import { registryKey } from '../src/organizer-inbox.js';

const options = { action: 'settings', enabled: true, model: false, retentionDays: 7 };
const run = { action: 'run' };
const payload = (texts, at = Date.now() - 10000) => ({ action: 'inbox', key: digest('session'), provider: 'Codex',
  messages: texts.map((text, i) => ({ key: digest(text + i), text, at: at + i })) });

async function fixture(t, cloud) {
  let store, owner;
  if (cloud) {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1', endpoint,
      credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } }));
    const table = 'memrize-test-' + randomUUID();
    await db.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
    t.after(async () => {
      await db.send(new DeleteTableCommand({ TableName: table }));
      db.destroy();
    });
    owner = randomUUID();
    store = new DynamoStore(db, table, owner, async () => [1, 0]);
    store.fileStorage = {};
    await store.ensureProfiles();
    process.env.MEMORY_CONSOLIDATION_REGISTRY = '1';
    t.after(() => { delete process.env.MEMORY_CONSOLIDATION_REGISTRY; });
  } else {
    store = new Store(':memory:');
    t.after(() => store.close());
    const now = Date.now();
    store.initialInvite('owner@example.test', 'invite', now, now + 60000);
    owner = store.acceptInvite('invite', 'none', 'session', now, now + 60000).id;
  }
  const [profile, other] = await store.profiles(owner);
  const id = profile.id;
  const now = Date.now(), params = { label: 'Test', permission: 'write' };
  const grant = store.db ? store.createGrant(id, params, 'hash', now, now + 60000)
    : await store.createRemoteConnection({ ...params, profileId: id, authentication: 'token' }, 'hash', now, now + 60000);
  const api = library(store, id);
  const enableFiles = () => api.settings(owner, { id: grant.id, enabled: true });
  return { store, owner, id, profile, other, grant, api, enableFiles,
    manage: op => organizer(store, id, op), send: body => historyImport(store, profile, body, grant) };
}

const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
for (const cloud of [false, true]) test('organizer works across capture, graph, review and forgetting on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, other, owner, grant, api, enableFiles, manage, send } = await fixture(t, cloud);
  const sample = payload(['My name is Avery.', 'I maintain Orchard.', 'We use SQLite for Orchard.',
    'I prefer dark mode.', 'We need to just test it.', 'I prefer dark theme.', 'I am logged into my account.']);
  assert.equal((await manage()).enabled, false);
  await assert.rejects(send(sample), { status: 403 });
  await enableFiles();
  await assert.rejects(send(sample), { status: 409 });
  await manage(options);
  const registered = async () => (await store.client.send(new GetCommand({ TableName: store.table, Key: registryKey(owner, id) }))).Item;
  if (cloud) assert.equal((await registered()).profileId, id);
  await assert.rejects(send(payload(['My password is a test.'])), { status: 403 });
  await assert.rejects(historyImport(store, other, sample, grant), { status: 403 });
  await assert.rejects(historyImport(store, other, sample), { status: 403 });
  assert.equal((await send(sample)).added, 7);
  assert.equal((await send(sample)).added, 0);
  assert.equal((await manage()).pending, 7);
  assert.deepEqual((await api.conversations()).conversations, []);
  assert.equal((await store.graphPage(id)).items.length, 0);
  if (cloud) {
    const stats = await sweep({ table: store.table, client: store.client, remaining: () => 720000,
      async run(worker, profile, input) {
        worker.embed = store.embed;
        assert.equal(worker.pk, store.pk);
        assert.equal(profile, id);
        assert.equal(input.scheduled, true);
        return runConsolidation(worker, profile, { scheduled: true, extract: () => assert.fail('model off') });
      } });
    assert.deepEqual(stats, { processed: 1, failed: 0, skipped: 0 });
  }
  const first = await manage(cloud ? undefined : run);
  assert.equal(first.pending, 0);
  assert.equal(first.lastRun.added, 4);
  assert.equal(first.lastRun.duplicates, 1);
  assert.equal(first.lastRun.linked, 1);
  assert.equal(first.recent.length, 4);
  const highlights = mapOverview((await store.graphPage(id)).items);
  assert.deepEqual(highlights.rows.map(r => r.title).sort(), ['Database · SQLite for Orchard', 'Name · Avery', 'Project · Orchard', 'Theme · dark mode']);
  const project = highlights.rows.find(row => row.title === 'Project · Orchard');
  const decision = highlights.rows.find(row => row.kind === 'Workflow');
  assert.deepEqual(project.links, [{ from: decision.id, to: project.id, type: 'part_of' }]);
  assert.deepEqual(project.links, decision.links);
  assert.equal((await store.graphPage(other.id)).items.length, 0);
  assert.equal((await organizer(store, other.id)).enabled, false);
  await send(payload(['I now prefer light mode.'], Date.now() - 100));
  const review = await manage(run);
  assert.deepEqual(review.previousRuns, [first.lastRun]);
  assert.equal(review.lastRun.added, 0);
  assert.equal(review.suggestions[0].action, 'supersedes');
  assert.equal((await store.graphPage(id)).items.length, 4);
  const approve = { action: 'accept', id: review.suggestions[0].id };
  await manage(approve);
  await assert.rejects(manage(approve), { status: 409 });
  const after = (await store.graphPage(id)).items;
  assert.equal(after.find(row => row.title === 'Theme · dark mode').status, 'superseded');
  assert.equal(mapOverview(after).rows.length, 4);
  const name = after.find(row => row.title === 'Name · Avery');
  await manage({ action: 'undo', id: name.id });
  assert.equal((await store.memory(id, name.id)).status, 'archived');
  await store.deleteMemory(id, name.id);
  const explicit = await store.createMemory(id, { title: 'Residence', body: 'I live in Denver.', kind: 'Fact' }, 'user', 'Owner', Date.now());
  await store.deleteMemory(id, explicit.id);
  await send(payload(['My name is Avery.', 'I live in Denver!', 'I now prefer light mode.']));
  assert.equal((await manage(run)).lastRun.added, 0);
  assert.equal((await store.graphPage(id)).items.length, 4);
  await send(sample);
  await manage({ ...options, enabled: false });
  assert.equal((await manage()).pending, 0);
  assert.deepEqual(await records(store, id).list('organizer-inbox#'), []);
  if (cloud) assert.equal(await registered(), undefined);
});

test('old automatic notes are reviewed, corrected notes and dismissed suggestions stay untouched', async t => {
  const { store, id, manage, send } = await fixture(t);
  const notes = ['I work on Orchard.', 'We use SQLite for Orchard.', 'We need to just test it.'];
  const legacy = notes.map(body => ({ title: body, body, kind: body.includes('SQLite') ? 'Workflow' : 'Fact', provider: 'Codex', at: null }));
  const { ids } = await send({ action: 'notes', notes: legacy });
  await manage(options);
  const result = await manage(run);
  assert.deepEqual(result.suggestions.map(s => s.action), ['archive', 'part_of']);
  await manage({ action: 'dismiss', id: result.suggestions[0].id });
  const { kind, title, body } = legacy[0];
  store.editMemory(id, ids[0], { title, body: body + ' Updated.', kind, version: 1 }, Date.now(), 'Owner');
  await assert.rejects(manage({ action: 'accept', id: result.suggestions[1].id }), { status: 409 });
  assert.equal((await manage(run)).suggestions.some(s => s.action === 'archive'), false);
  assert.equal((await send({ action: 'notes', notes: legacy })).staged, 3);
  assert.equal((await manage(run)).lastRun.added, 0);
});

for (const cloud of [false, true]) test('model proposals have priority and separate capacity from historical cleanup on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, send, enableFiles } = await fixture(t, cloud);
  await enableFiles();
  const legacy = Array.from({ length: 41 }, (_, i) => {
    const body = 'We need to test build ' + i + '.';
    return { title: body, body, kind: 'Fact', provider: 'Codex', at: null };
  });
  for (let i = 0; i < legacy.length; i += 20) await send({ action: 'notes', notes: legacy.slice(i, i + 20) });
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
  await manage({ ...options, model: true });
  const cleanup = (await manage(run)).suggestions;
  assert.equal(cleanup.length, 40);
  assert.ok(cleanup.every(s => s.action === 'archive'));

  const texts = Array.from({ length: 41 }, (_, i) => 'My studio specializes in accessible design for group ' + i + '.');
  const extract = async ({ messages }) => messages.map(({ text }, message) =>
    ({ message, quote: text, kind: 'Fact', title: 'Studio · Accessible design' }));
  const processInbox = () => runConsolidation(store, id, { extract });
  for (let i = 0; i < 40; i += 10) {
    await send(payload(texts.slice(i, i + 10)));
    assert.equal((await processInbox()).pending, 0);
  }
  const { suggestions } = await manage();
  assert.deepEqual(suggestions.slice(0, 40).map(s => s.body), texts.slice(0, 40));
  assert.deepEqual(suggestions.slice(40), cleanup);
  await send(payload([texts[40]]));
  await assert.rejects(processInbox(), { status: 409 });
  assert.equal((await manage()).pending, 1);
  await manage({ action: 'dismiss', id: suggestions[0].id });
  assert.equal((await processInbox()).pending, 0);
  const retried = await manage();
  assert.deepEqual(retried.suggestions.slice(0, 40).map(s => s.body), texts.slice(1));
  assert.deepEqual(retried.suggestions.slice(40), cleanup);
});

test('model is opt-in, grounded, scoped, atomic on failure and safe on concurrent opt-out', async t => {
  const { store, id, other, manage, send, enableFiles } = await fixture(t);
  await enableFiles();
  await manage(options);
  const text = 'My studio specializes in accessible design.';
  await send({ ...payload([text]), key: digest('first') });
  const extract = async ({ messages, memories }) => {
    assert.deepEqual(messages, [{ text }]);
    assert.equal(memories.length, 0);
    return [{ message: 0, quote: text, kind: 'Fact', title: 'Studio · Accessible design' }];
  };
  await runConsolidation(store, id, { extract: () => assert.fail('model off') });
  assert.equal((await manage()).recent.length, 0);
  store.createMemory(other.id, { body: text, title: 'Studio', kind: 'Fact' }, 'user', 'Test', Date.now());
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
  await manage({ ...options, model: true });
  await send(payload([text]));
  await assert.rejects(runConsolidation(store, id, { extract: async () => { throw new Error('offline'); } }), /offline/u);
  assert.equal((await manage()).pending, 1);
  await runConsolidation(store, id, { extract });
  const item = (await manage()).suggestions[0];
  assert.equal(item.body, text);
  assert.equal(item.action, 'save');
  await manage({ action: 'accept', id: item.id });
  assert.equal(store.graphPage(id).items.length, 1);
  await send(payload(['My name is Avery.']));
  await assert.rejects(runConsolidation(store, id, { extract: async () => {
    await manage({ ...options, enabled: false });
    return [];
  } }), { status: 409 });
  assert.equal((await manage()).pending, 0);
  assert.equal(store.graphPage(id).items.length, 1);
});

test('nightly pass reads only user messages from still-saved conversations and skips idle profiles', async t => {
  const { store, id, grant, api, manage, enableFiles } = await fixture(t);
  await enableFiles();
  await manage(options);
  const agent = library(store, id, 'Test', grant);
  const save = messages => agent.saveConversation({ title: 'Synthetic', messages });
  const old = await save([{ role: 'user', text: 'I live in Dublin.' }]);
  await api.removeConversation(old.conversation.id);
  await save([{ role: 'user', text: 'I work on Orchard.' }, { role: 'assistant', text: 'I live in Tokyo.' },
    { role: 'user', text: 'My password is fake.' }, { role: 'tool', text: 'I live in Paris.' }]);
  const now = Date.now();
  assert.deepEqual(await localSweep(store, now), { profiles: 1, failed: 0 });
  assert.deepEqual(await localSweep(store, now), { profiles: 0, failed: 0 });
  assert.deepEqual(store.graphPage(id).items.map(row => row.title), ['Project · Orchard']);
  assert.deepEqual(await runConsolidation(store, id, { scheduled: true }), { pending: 0 });
});

test('a replay stays out of the model and changing consent during a slow profile read cancels extraction', async t => {
  const { store, id, enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
  await manage({ ...options, model: true });
  const message = payload(['I live in Denver.']);
  await send(message);
  const calls = [];
  const extract = async input => { calls.push(input); return []; };
  await runConsolidation(store, id, { extract });
  await store.deleteMemory(id, store.graphPage(id).items[0].id);
  assert.equal((await send(message)).added, 0);
  await runConsolidation(store, id, { extract });
  assert.equal(calls.length, 1);
  await send(payload(['My name is Avery.']));
  const read = store.organizerRows.bind(store);
  store.organizerRows = async profile => {
    const result = read(profile);
    await manage({ ...options, enabled: false });
    return result;
  };
  await assert.rejects(runConsolidation(store, id, { extract }), { status: 409 });
  assert.equal(calls.length, 1);
  assert.deepEqual(store.graphPage(id).items, []);
});

test('reviewing one conflict refreshes the sibling without allowing stale approvals', async t => {
  const { store, id, enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  await manage(options);
  await send(payload(['I prefer Vim.', 'I prefer VS Code.', 'I prefer Zed.']));
  const { suggestions } = await manage(run);
  assert.deepEqual(suggestions.map(s => s.action), ['contradicts', 'contradicts']);
  const revised = await manage({ action: 'accept', id: suggestions[0].id });
  assert.equal(revised.suggestions.length, 1);
  assert.equal(revised.suggestions[0].body, suggestions[1].body);
  assert.equal(revised.recent.length, 0);
  await assert.rejects(manage({ action: 'accept', id: suggestions[1].id }), { status: 409 });
  await manage({ action: 'dismiss', id: revised.suggestions[0].id });
  assert.equal(store.graphPage(id).items.filter(row => row.status === 'conflicting').length, 2);
});

test('retention is based on arrival and a revoked grant cannot add inbox items', async t => {
  const { store, id, owner, grant, enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  await manage({ ...options, retentionDays: 1 });
  await send(payload(['My name is Avery.'], 1));
  assert.equal((await manage()).pending, 1);
  const db = records(store, id);
  const config = await db.read('organizer');
  config.queue[0].at -= 86400001;
  await db.commit(await db.read('state'), [['organizer', config]]);
  assert.equal((await manage(run)).lastRun.processed, 0);
  assert.deepEqual(await db.list('organizer-inbox#'), []);
  assert.equal(store.graphPage(id).items.length, 0);
  store.revokeGrant(owner, grant.id);
  await assert.rejects(send(payload(['My name is Bea.'])), { status: 403 });
  assert.equal((await manage()).pending, 0);
});

test('high-density messages resume on the next batch and rephrased facts stay forgotten', async t => {
  const { store, id, enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  await manage(options);
  const dense = Array.from({ length: 17 }, (_, i) => 'I maintain Orchard' + i + '.').join(' ');
  await send(payload([dense]));
  const first = await manage(run);
  assert.equal(first.lastRun.added, 12);
  assert.equal(first.pending, 1);
  const next = await manage(run);
  assert.equal(next.lastRun.added, 5);
  assert.equal(next.pending, 0);
  await send(payload(['I prefer VS Code.', 'I live in Denver.']));
  await manage(run);
  const created = store.graphPage(id).items.filter(row => row.title.includes('VS Code') || row.title.includes('Denver'));
  assert.equal(created.length, 2);
  for (const row of created) store.deleteMemory(id, row.id);
  await send(payload(['I now prefer vscode.', 'I am based in Denver!']));
  assert.equal((await manage(run)).lastRun.added, 0);
});

test('an explicit edit during extraction prevents stale backlinks and preserves the entire pending batch', async t => {
  const { store, id, enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
  await manage({ ...options, model: true });
  const project = store.createMemory(id, { title: 'Project · Orchard', body: 'I maintain Orchard.', kind: 'Fact' }, 'user', 'Test', 1);
  await send(payload(['We use SQLite for Orchard.']));
  await assert.rejects(runConsolidation(store, id, { extract: async () => {
    store.editMemory(id, project.id, { title: 'Atlas', body: 'I maintain Atlas.', kind: 'Fact', version: 1 }, Date.now(), 'Owner');
    return [];
  } }), { status: 409 });
  assert.equal((await manage()).pending, 1);
  assert.equal(store.graphPage(id).items.length, 1);
  await manage(options);
  const result = await manage(run);
  assert.equal(result.lastRun.added, 1);
  assert.equal(result.lastRun.linked, 0);
});

test('malformed selections retry once without context and recheck consent before resending', async t => {
  const { store, id, manage, enableFiles, send } = await fixture(t);
  await enableFiles();
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
  await manage({ ...options, model: true });
  const text = 'My studio specializes in accessible design.';
  store.createMemory(id, { title: 'Studio', body: 'I work at a design studio.', kind: 'Fact' }, 'user', 'Test', Date.now());
  await send(payload([text]));
  const invalid = () => Object.assign(new Error('Invalid selection'), { retryFactsOnly: true });
  let attempts = 0;
  await runConsolidation(store, id, { extract: async (input, retry) => {
    if (++attempts === 1) {
      assert.equal(input.memories.length, 1);
      throw invalid();
    }
    assert.ok(retry.factsOnly);
    assert.deepEqual(input.memories, []);
    return [{ message: 0, quote: text, kind: 'Fact', title: 'Studio · Accessible design' }];
  } });
  assert.equal(attempts, 2);
  assert.equal((await manage()).suggestions[0].action, 'save');
  await send(payload(['My studio is in Denver.']));
  await assert.rejects(runConsolidation(store, id, { extract: async () => {
    attempts++;
    await manage(options);
    throw invalid();
  } }), { status: 409 });
  assert.equal(attempts, 3);
  assert.equal((await manage()).pending, 1);
});
