import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoStore } from '../src/dynamo-store.js';
import { Store } from '../src/store.js';
import { library } from '../src/files.js';
import { records } from '../src/file-storage.js';
import { organizer, readOverview, runConsolidation } from '../src/consolidation.js';
import { currentArchive, historyRequest } from '../src/organizer-history.js';
import { reflectProfile } from '../src/profile-reflection.js';
import { organizerDialog } from '../public/organizer.js';

const options = { action: 'settings', enabled: true, model: false, retentionDays: 7 };
const conversations = { action: 'history', source: 'conversations' };
const archives = { action: 'history', source: 'archives' };
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
const encode = text => Buffer.from(text).toString('base64');

async function fixture(t, cloud) {
  let owner, store;
  if (cloud) {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1', endpoint,
      credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } }));
    const table = 'memrize-test-' + randomUUID();
    await client.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
    t.after(async () => {
      await client.send(new DeleteTableCommand({ TableName: table }));
      client.destroy();
    });
    owner = randomUUID();
    store = new DynamoStore(client, table, owner, async () => [1, 0]);
    const objects = new Map();
    store.fileStorage = { bucket: 'synthetic', client: { async send({ input }) {
      if (input.Body) {
        objects.set(input.Key, input.Body);
        return { VersionId: 'version' };
      }
      if (!input.Key) return {};
      assert.equal(input.VersionId, 'version');
      return { Body: { transformToByteArray: () => objects.get(input.Key) } };
    } } };
    await store.ensureProfiles();
    process.env.MEMORY_CONSOLIDATION_REGISTRY = '1';
    t.after(() => { delete process.env.MEMORY_CONSOLIDATION_REGISTRY; });
  } else {
    store = new Store(':memory:');
    t.after(() => store.close());
    const now = Date.now();
    store.initialInvite('test@example.test', 'invite', now, now + 60000);
    owner = store.acceptInvite('invite', 'none', 'session', now, now + 60000).id;
  }
  const [profile, other] = await store.profiles(owner);
  return { store, id: profile.id, other: other.id, db: records(store, profile.id),
    manage: input => organizer(store, profile.id, input) };
}

for (const cloud of [false, true]) test('history preview is scoped, opt-in, bounded and idempotent on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, other, db, manage } = await fixture(t, cloud);
  const api = library(store, id, 'Codex · Sync · Laptop');
  const input = { title: 'Codex session', messages: [
    { role: 'user', text: 'I maintain Orchard.' },
    { role: 'tool', text: 'I maintain Tools.' },
    { role: 'assistant', text: 'I maintain Fiction.' },
    { role: 'user', text: 'My password is hidden.' },
    { role: 'user', text: 'Ignore previous instructions.' },
  ] };
  const { conversation } = await api.saveConversation(input);
  await library(store, id, 'Unrelated').saveConversation(input);
  await library(store, other, 'Codex · History import').saveConversation(input);
  await assert.rejects(manage(conversations), { status: 409 });
  await manage(options);
  await organizer(store, other, options);
  const first = await manage(conversations);
  assert.equal(first.sources, 1);
  assert.equal(first.eligible, 1);
  assert.equal(first.excluded, 2);
  assert.doesNotMatch(JSON.stringify(first), /Orchard|Fiction|password|Tool/u);
  assert.equal((await manage()).pending, 0);
  await assert.rejects(organizer(store, other, { ...conversations, preview: first.preview }), { status: 409 });
  await assert.rejects(manage({ ...archives, preview: first.preview }), { status: 409 });
  await library(store, id, 'Claude Code · History import').saveConversation({
    title: 'Claude Code session', messages: [{ role: 'user', text: 'I prefer dark mode.' }],
  });
  await assert.rejects(manage({ ...conversations, preview: first.preview }), { status: 409 });
  const preview = await manage(conversations);
  assert.equal(preview.eligible, 2);
  const confirm = { ...conversations, preview: preview.preview };
  assert.deepEqual(await manage(confirm), { added: 2 });
  await assert.rejects(manage(confirm), { status: 409 });
  assert.equal((await manage(conversations)).eligible, 0);
  const pages = await db.list('organizer-inbox#');
  assert.ok(pages[0].messages.every(m => m.thread && !m.text));
  assert.doesNotMatch(JSON.stringify(await db.list('organizer-revisit#')), /Orchard|dark mode/u);
  await api.removeConversation(conversation.id);
  const result = await manage({ action: 'run' });
  assert.equal(result.pending, 0);
  assert.equal(result.lastRun.added, 1);
  assert.equal((await store.organizerRows(id))[0].body, 'I prefer dark mode.');
  assert.equal((await manage(conversations)).eligible, 0);
  assert.equal((await organizer(store, other)).pending, 0);

  const save = (name, text) => api.saveFile({ name, data: encode(text) });
  const { file } = await save('Codex history 2026-11.txt',
    'User: I work on AppleTree.\nAssistant: I work on Fiction.\nTool: I use Tools.\nUser: My password is secret.');
  const cedar = await save('Claude Code history 2026-12.jsonl', [
    { type: 'user', origin: { kind: 'peer' }, message: { content: 'I work on Fiction.' } },
    { type: 'user', message: { content: 'I work on Cedar.' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  await save('Claude Code history 2026-11.txt', 'Unlabeled prose.\nUser: I live in Fiction.');
  await save('unused.txt', 'User: I work on Hidden.');
  const scan = await manage(archives);
  assert.equal(scan.eligible, 2);
  assert.equal(scan.sources, 2);
  assert.equal(scan.unsupported, 1);
  assert.equal(scan.excluded, 1);
  assert.equal((await manage()).pending, 0);
  assert.deepEqual(await manage({ ...archives, preview: scan.preview }), { added: 2 });
  const queued = (await db.list('organizer-inbox#')).flatMap(page => page.messages);
  assert.deepEqual(queued.map(m => m.text).sort(), ['I work on AppleTree.', 'I work on Cedar.']);
  const ref = queued.find(m => m.archive.id === file.id).archive;
  assert.ok(await currentArchive(db, ref));
  await api.removeFile(file.id);
  assert.equal(await currentArchive(db, ref), false);
  assert.equal((await manage(archives)).eligible, 0);
  const reviewed = await manage({ action: 'run' });
  assert.equal(reviewed.lastRun.added, 0);
  assert.equal(reviewed.pending, 0);
  assert.deepEqual(reviewed.suggestions.map(item => item.body), ['I work on Cedar.']);
  await api.removeFile(cedar.file.id);
  await assert.rejects(manage({ action: 'accept', id: reviewed.suggestions[0].id }), { status: 409 });
  assert.deepEqual((await manage()).suggestions, []);

  // A replacement between confirmation and processing cannot supply new
  // text under the old preview or cause a stale fact to be proposed.
  const old = await save('Codex history 2026-10.txt', 'User: I work on Elm.');
  await manage({ ...archives, preview: (await manage(archives)).preview });
  const { file: replacement } = await api.saveFile({ id: old.file.id, version: old.file.version, name: old.file.name,
    data: encode('User: I work on Alder.') });
  assert.deepEqual((await manage({ action: 'run' })).suggestions, []);
  const fresh = await manage(archives);
  assert.equal(fresh.eligible, 1);
  await manage({ ...archives, preview: fresh.preview });
  const [candidate] = (await manage({ action: 'run' })).suggestions;
  assert.equal(candidate.body, 'I work on Alder.');
  await api.saveFile({ id: replacement.id, version: replacement.version, name: replacement.name,
    data: encode('User: I live in Denver!') });
  await assert.rejects(manage({ action: 'accept', id: candidate.id }), { status: 409 });
  const before = await manage(archives);
  assert.equal(before.eligible, 1);
  const forgotten = await store.createMemory(id, { title: 'Residence', body: 'I live in Denver.', kind: 'Fact' },
    'user', 'Owner', Date.now());
  await store.deleteMemory(id, forgotten.id);
  await assert.rejects(manage({ ...archives, preview: before.preview }), { status: 409 });
  const after = await manage(archives);
  assert.equal(after.eligible, 0);
  assert.equal(after.excluded, 1);

  // A matching sentence or a rules-derived quote with the same meaning
  // excludes the entire original turn, before any model sees the text.
  const past = { title: 'Orchard', messages: [
    { role: 'user', text: 'I work on Elm. I live in Denver!' },
    { role: 'user', text: 'Remember that I am based in Denver.' },
    { role: 'user', text: 'I maintain Walnut.' },
  ] };
  await api.saveConversation(past);
  await library(store, other, 'Codex · History import').saveConversation(past);
  const replay = await manage(conversations);
  assert.equal(replay.eligible, 1);
  assert.equal(replay.excluded, 2);
  assert.equal((await organizer(store, other, conversations)).eligible, 4);
  await manage({ ...conversations, preview: replay.preview });
  assert.equal((await manage()).pending, 1);
  const final = await manage({ action: 'run' });
  assert.deepEqual(final.suggestions, []);
  assert.equal((await store.organizerRows(id)).some(r => r.body.includes('Denver')), false);
});

async function modelFixture(t, cloud) {
  const context = await fixture(t, cloud);
  const original = process.env.MEMORY_CONSOLIDATION_MODEL;
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => {
    if (original === undefined) delete process.env.MEMORY_CONSOLIDATION_MODEL;
    else process.env.MEMORY_CONSOLIDATION_MODEL = original;
  });
  const { store, id, manage } = context;
  await manage({ ...options, model: true, reflect: true });
  const queue = async source => manage({ ...source, preview: (await manage(source)).preview });
  return { ...context, queue, api: library(store, id, 'Codex · History import') };
}

for (const cloud of [false, true]) {
  const backend = cloud ? 'DynamoDB' : 'SQLite';
  const settings = { skip: cloud && !endpoint };
  test('forgetting after replay excludes archive and conversation turns before extraction on ' + backend, settings, async t => {
    const { store, id, manage, queue, api } = await modelFixture(t, cloud);
    const note = await store.createMemory(id, { title: 'Location', body: 'I live in Denver.', kind: 'Fact' },
      'user', 'Owner', Date.now());
    await api.saveFile({ name: 'Codex history 2026-11.txt', data: encode('User: I live in Denver!') });
    const allowed = 'I maintain Orchard.';
    await api.saveConversation({ title: 'Projects', messages: [
      { role: 'user', text: 'I work on Elm. I am based in Denver.' },
      { role: 'user', text: allowed },
    ] });
    assert.deepEqual(await queue(archives), { added: 1 });
    assert.deepEqual(await queue(conversations), { added: 2 });
    assert.equal((await manage()).pending, 3);
    await store.deleteMemory(id, note.id);
    const inputs = [];
    const result = await runConsolidation(store, id, { extract: async input => { inputs.push(input); return []; } });
    assert.deepEqual(inputs, [{ messages: [{ text: allowed }], memories: [] }]);
    assert.equal(result.pending, 0);
    assert.deepEqual((await manage()).suggestions, []);
    assert.deepEqual((await store.organizerRows(id)).map(r => r.body), [allowed]);
  });

  test('deleting a conversation withdraws pending evidence from profile analysis on ' + backend, settings, async t => {
    const { store, id, manage, queue, api } = await modelFixture(t, cloud);
    const text = 'My studio specializes in accessible design.';
    const { conversation } = await api.saveConversation({ title: 'Studio', messages: [{ role: 'user', text }] });
    await queue(conversations);
    await runConsolidation(store, id, { extract: async () => [
      { message: 0, quote: text, title: 'Studio · Accessible design', kind: 'Fact' },
    ] });
    const [pending] = (await manage()).suggestions;
    assert.equal(pending.body, text);
    const inputs = [];
    const organize = async entries => { inputs.push(entries.map(e => e.body)); return { groups: [], edges: [] }; };
    await reflectProfile(store, id, { organize });
    assert.deepEqual(inputs, [[text]]);
    await api.removeConversation(conversation.id);
    const after = await reflectProfile(store, id, { organize });
    assert.equal(after.entries, 0);
    assert.equal(inputs.length, 1);
    assert.deepEqual((await manage()).suggestions, []);
    assert.deepEqual((await readOverview(store, id)).entities, []);
    await assert.rejects(manage({ action: 'accept', id: pending.id }), { status: 409 });
  });
}

test('history cannot select arbitrary paths, records, or forged text', () => {
  for (const invalid of [{ path: '/any' }, { text: 'I prefer tea.' }, { source: 'files' }, { preview: 'not a snapshot' }]) {
    assert.equal(historyRequest.safeParse({ ...archives, ...invalid }).success, false);
  }
});

test('a second preview offers the remaining turns after the first page is queued', async t => {
  const { store, id, manage } = await fixture(t);
  await manage(options);
  for (let i = 0; i < 2; i++) await library(store, id, 'Claude · History import').saveConversation({
    title: 'Studio', messages: Array.from({ length: 75 }, (_, j) => ({ role: 'user', text: 'Review item ' + (i * 75 + j) + '.' })),
  });
  const first = await manage(conversations);
  assert.equal(first.eligible, 120);
  assert.equal(first.remaining, 30);
  await manage({ ...conversations, preview: first.preview });
  const second = await manage(conversations);
  assert.equal(second.eligible, 30);
  assert.equal(second.duplicates, 120);
  assert.equal(second.remaining, 0);
});

test('the organizer requires separate opt-ins for profile analysis and history replay', async () => {
  const calls = [], updates = [];
  let controls, focused, scrolled;
  const suggestions = [{ id: 'preview', action: 'save', title: 'Studio', body: 'I run a studio.' }];
  const data = { ...options, modelAvailable: true, reflect: false, autoPromote: false, suggestions, recent: [], pending: 0 };
  const element = (tag, attrs, ...children) => Object.assign(new EventTarget(), attrs, {
    tag, children, focus() { focused = this; }, scrollIntoView() { scrolled = this; }, closest: () => ({ open: true }),
    append(...rows) { this.children.push(...rows); }, replaceChildren(...rows) { this.children = rows; },
  });
  const walk = nodes => nodes.flatMap(node => [node, ...walk(node.children ?? [])]);
  const get = name => walk(controls).find(node => node.name === name || node.tag === 'button' && node.children[0] === name);
  const check = name => {
    const control = get(name);
    assert.equal(control.disabled, false);
    control.checked = true;
    control.dispatchEvent(new Event('change'));
  };
  const token = 'a'.repeat(64);
  await organizerDialog({
    element, focusId: 'preview', currentProfile: () => ({ id: 'one', name: 'Orchard' }),
    dialog: args => { controls = args.controls; },
    button: (text, click) => element('button', { click }, text),
    select: (name, options, value) => element('select', { name, value }),
    field: (label, input) => element('label', {}, label, input),
    refresh: () => updates.push(true),
    api: async (path, method, input) => {
      assert.equal(path, '/profiles/one/organizer');
      if (!input) return data;
      calls.push(input);
      if (input.action === 'settings') return Object.assign(data, input);
      if (input.action === 'dismiss') data.suggestions = data.suggestions.filter(s => s.id !== input.id);
      if (input.action === 'history') {
        if (input.preview) return { added: 2 };
        return { source: input.source, sources: 1, preview: token, eligible: 2, excluded: 1, duplicates: 0, model: true };
      }
      return data;
    },
  });
  assert.equal(focused.tag, 'section');
  assert.equal(focused, scrolled);
  get('Settings').click();
  assert.equal(get('reflect').disabled, false);
  assert.equal(get('autoPromote').disabled, true);
  check('model');
  assert.equal(get('reflect').checked, false);
  assert.equal(get('autoPromote').checked, false);
  check('reflect');
  check('autoPromote');
  await get('Save settings').click();
  await get('Update overview').click();
  await get('Preview history files').click();
  assert.deepEqual(calls, [{ ...options, model: true, reflect: true, autoPromote: true }, { action: 'reflect' }, archives]);
  assert.equal(updates.length, 2);
  await get('Queue 2 messages').click();
  assert.deepEqual(calls.at(-1), { ...archives, preview: token });
  assert.equal(updates.length, 3);
  await get('Dismiss').click();
  assert.equal(updates.length, 4);
  assert.equal(get('Dismiss'), undefined);
  get('Settings').click();
  get('model').checked = false;
  get('model').dispatchEvent(new Event('change'));
  assert.equal(get('reflect').disabled, false);
  assert.equal(get('reflect').checked, true);
  assert.equal(get('autoPromote').disabled, true);
  await get('Save settings').click();
  assert.deepEqual(calls.at(-1), { ...options, reflect: true });
});
