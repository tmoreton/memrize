import { projectPage } from '../src/project-membership.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { fileAccess, library } from '../src/files.js';
import { records, digest } from '../src/file-storage.js';
import { historyImport } from '../src/history-import.js';
import { changeTrash, listTrash, removeMemory } from '../src/trash.js';
import { revision } from '../src/organizer-writes.js';
import { correctionFor, organizer, readOverview, recentChanges, runConsolidation, undoActivity } from '../src/consolidation.js';
import { reflectProfile } from '../src/profile-reflection.js';
import { localSweep } from '../src/local-organizer.js';
import { sweep } from '../src/consolidation-worker.js';
import { mapOverview } from '../public/map-overview.js';
import { captureStatement, registryKey } from '../src/organizer-inbox.js';
import { forgottenClaims } from '../src/organizer-history.js';
import { stableId } from '../src/workspace-records.js';
import { saveReceipt, saveRequest } from '../src/save-receipts.js';
import { approveCapture, approveProjectSaves, approveTabSaves, captureApproval, connectionCapture, ownerCapture, submitAutoSave, withCaptureDefaults, withCaptureHealth } from '../src/capture.js';
import { allThreads } from '../public/capture-scope.js';
import { changeGraph } from '../src/memory-graph.js';

const options = { action: 'settings', enabled: true, model: false, retentionDays: 7 };
const run = { action: 'run' };
const payload = (texts, at = Date.now() - 10000) => ({ action: 'inbox', key: digest('session'), provider: 'Codex',
  messages: texts.map((text, i) => ({ key: digest(text + i), text, at: at + i })) });

async function fixture(t, cloud, permission = 'write') {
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
  const now = Date.now(), params = { label: 'Test', permission };
  const grant = store.db ? store.createGrant(id, params, 'hash', now, now + 60000)
    : await store.createRemoteConnection({ ...params, profileId: id, authentication: 'token' }, 'hash', now, now + 60000);
  const api = library(store, id);
  const enableFiles = () => api.settings(owner, { id: grant.id, enabled: true });
  return { store, owner, id, profile, other, grant, api, enableFiles,
    manage: op => organizer(store, id, op), send: body => historyImport(store, profile, body, grant) };
}

const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
for (const cloud of [false, true]) test('automatic capture defaults on until explicitly disabled and waits for approval on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, owner, profile, other, manage, grant: existing } = await fixture(t, cloud);
  const choices = () => withCaptureDefaults(store, [profile, other]);
  const untouched = await manage();
  assert.equal(untouched.captureDefault, true);
  assert.equal(untouched.enabled, false);
  assert.equal(untouched.model, false);
  assert.deepEqual(await choices(), [profile, other].map(p => ({ ...p, captureDefault: true })));
  assert.ok(!await records(store, id).read('organizer'));
  const off = await manage({ ...options, enabled: false, modelOnly: true });
  assert.equal(off.captureDefault, false);
  const [disabled] = await withCaptureHealth(store, [existing]);
  assert.equal(disabled.processing, 'off');
  assert.equal(disabled.autoSave, true);
  assert.deepEqual(await connectionCapture(store, existing), { direct: false, processing: 'off' });
  assert.deepEqual(Object.keys(disabled).sort(), [...Object.keys(existing), 'processing'].sort());
  await assert.rejects(captureStatement(store, id, 'I prefer dark mode.', existing), { status: 409 });
  assert.deepEqual(await choices(), [{ ...profile, captureDefault: false }, { ...other, captureDefault: true }]);
  const now = Date.now();
  const request = { id: randomUUID(), profileId: id, hash: digest('native-default'), permission: 'edit',
    label: 'Claude Code', client: 'claude', authentication: 'token',
    capture: captureApproval.parse({ scope: allThreads(), projects: [], files: false,
      organizer: true, includeExisting: false, model: true }) };
  await assert.rejects(approveCapture(store, { ...request, autoSave: false }, now, now + 60000), { status: 400 });
  await approveCapture(store, request, now, now + 60000, cloud ? store.put('SETUP#' + request.id, { owner }) : undefined);
  const grant = cloud ? await store.remoteConnection(request.id) : store.grant(request.hash, now);
  assert.ok(grant.autoSave && grant.managedCapture);
  const approved = await manage();
  assert.ok(approved.enabled && approved.model && approved.captureDefault);
  assert.equal((await captureStatement(store, id, "Don't save this chat.", existing)).status, 'skipped');
  assert.equal((await manage()).pending, 0);
  const [direct, native] = await withCaptureHealth(store, [existing, grant]);
  assert.equal(direct.processing, 'automatic');
  assert.equal(native.processing, direct.processing);
  assert.equal(native.health.state, 'starting');
  assert.ok(!await fileAccess(store, grant));
  assert.ok(!(await organizer(store, other.id)).enabled);
  assert.equal((await ownerCapture(store, owner, id, request.id)).since, now);
});

for (const cloud of [false, true]) test('model auto-save works without file grants or a native watcher on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, owner, manage, other, profile } = await fixture(t, cloud);
  const now = Date.now();
  const grant = { profileId: id, label: 'Agent', client: 'token', authentication: 'token',
    permission: 'write', modelAutoSave: true, hash: digest('scoped') };
  for (const limited of [{ permission: 'read' }, { autoSave: false }, { modelAutoSave: false }]) {
    await assert.rejects(approveCapture(store, { ...grant, ...limited }, now, now + 60000), { status: 400 });
  }
  assert.equal((await manage()).enabled, false);
  const connection = await approveCapture(store, grant, now, now + 60000);
  assert.equal((await manage()).modelOnly, true);
  const project = { id: randomUUID(), label: 'Project', permission: 'write', hash: digest('project') };
  await approveProjectSaves(store, id, [project], now, now + 60000);
  await assert.rejects(approveProjectSaves(store, other.id, [project], now, now + 60000), { status: 409 });
  assert.equal((await organizer(store, other.id)).enabled, false);
  await approveTabSaves(store, owner, id, now);
  assert.equal((await store.profile(owner, id, true)).chatgptShare.sharedAt, now);
  for (const agent of [project, connection]) {
    assert.ok(!await records(store, id).read('access#' + agent.id));
    assert.ok(!await records(store, id).read('capture#' + agent.id));
    await assert.rejects(historyImport(store, profile, { action: 'capture-status' }, agent), { status: 403 });
  }
  let calls = 0;
  t.mock.method(BedrockRuntimeClient.prototype, 'send', async command => {
    assert.equal(command.input.modelId, 'amazon.nova-lite-v1:0');
    if (++calls === 1) throw new Error('unavailable');
    return { stopReason: 'end_turn', output: { message: { content: [{ text: JSON.stringify([
      { source: 's0', title: 'Framework', kind: 'Workflow', review: false },
    ]) }] } } };
  });
  const statement = 'Our team builds every dashboard with Svelte.';
  assert.equal((await submitAutoSave(store, id, statement, connection)).status, 'pending');
  const failed = await manage();
  assert.ok(failed.modelIssue);
  assert.equal(failed.pending, 1);
  assert.equal(failed.recent.length, 0);
  assert.equal((await submitAutoSave(store, id, 'I prefer dark mode.')).status, 'skipped');
  const done = await manage();
  assert.equal(calls, 2);
  assert.equal(done.pending, 0);
  assert.equal(done.modelIssue, undefined);
  assert.deepEqual(done.recent.map(row => row.title), ['Framework']);
  assert.equal(done.lastRun.skipped, 1);
});

for (const cloud of [false, true]) test('a memory-only watcher can submit approved messages without library access on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, owner, profile, manage } = await fixture(t, cloud);
  const now = Date.now();
  const capture = captureApproval.parse({ scope: allThreads(), projects: [], files: false, resumeAtLogin: true,
    organizer: true, includeExisting: true, model: true });
  const native = { id: randomUUID(), profileId: id, hash: digest('proof'), autoSave: true, permission: 'edit',
    label: 'Codex', client: 'codex', authentication: 'token', capture };
  await approveCapture(store, native, now, now + 60000, cloud ? store.put('SETUP#' + native.id, { owner }) : undefined);
  const grant = cloud ? await store.remoteConnection(native.id) : store.grant(native.hash, now);
  const send = body => historyImport(store, profile, body, grant);
  assert.ok(!await fileAccess(store, grant));
  for (const mode of ['files', 'conversations']) await assert.rejects(send({ action: 'status', mode }), { status: 403 });
  const { revision, active, resumeAtLogin } = await send({ action: 'capture-status' });
  assert.ok(active && resumeAtLogin);
  const excluded = texts => send({ ...payload(texts), key: digest('private'), project: null, revision });
  assert.equal((await excluded(['I prefer blue mugs.', "Don't remember anything from this conversation."])).added, 0);
  assert.equal((await excluded(['I live in Denver.'])).added, 0);
  assert.equal((await manage()).pending, 0);
  const batch = { ...payload(['I prefer dark mode.']), project: null, revision };
  assert.equal((await send(batch)).added, 1);
  assert.equal((await send(batch)).added, 0);
  assert.equal((await manage()).pending, 1);
  await ownerCapture(store, owner, id, grant.id, { revision, scope: allThreads(), paused: true });
  await assert.rejects(send(batch), { status: 409 });
});

for (const cloud of [false, true]) test('native Inbox approval, scoped ingestion, model outcomes and pause on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, owner, manage, api, other, profile } = await fixture(t, cloud);
  const now = Date.now(), project = 'a'.repeat(24);
  const capture = captureApproval.parse({ scope: allThreads(), projects: [{ provider: 'Codex', id: project, name: 'Atlas' }],
    files: true, organizer: true, includeExisting: true, model: true });
  const native = { id: randomUUID(), profileId: id, hash: digest('proof'), autoSave: true, permission: 'edit',
    label: 'Codex', client: 'codex', authentication: 'token', capture };
  const approve = grant => approveCapture(store, grant, now, now + 60000,
    cloud ? store.put('SETUP#' + grant.id, { owner }) : undefined);
  for (const limited of [{ session: true }, { permission: 'write' }, { autoSave: false }, { client: 'agent' }]) {
    await assert.rejects(approve({ ...native, ...limited }), { status: 400 });
  }
  assert.equal((await manage()).enabled, false);
  await approve(native);
  await assert.rejects(approve({ ...native, profileId: other.id }), { status: 409 });
  assert.equal((await organizer(store, other.id)).enabled, false);
  assert.equal((await manage()).modelOnly, true);
  assert.equal((await manage()).modelName, 'Amazon Nova Lite');
  await assert.rejects(manage(options), /requires model extraction/u);
  const grant = () => cloud ? store.remoteConnection(native.id) : store.grant(native.hash, Date.now());
  const send = async body => historyImport(store, profile, body, await grant());
  const status = () => send({ action: 'capture-status' });
  const ownerSettings = change => ownerCapture(store, owner, id, native.id, change);
  await assert.rejects(ownerCapture(store, owner, other.id, native.id), { status: 404 });
  const { revision, since, active } = await status();
  assert.ok(active);
  assert.equal(since, 0);
  const batch = { ...payload(['I prefer dark mode.', 'I use Neovim.', 'I maintain Orchard.']), project, revision };
  await assert.rejects(send(payload(['I prefer dark mode.'])), { status: 409 });
  assert.equal((await send(batch)).added, 3);
  assert.equal((await send(batch)).added, 0);
  await assert.rejects(runConsolidation(store, id, { extract: async () => { throw new Error('offline'); } }), /offline/u);
  assert.equal((await manage()).pending, 3);
  const result = await runConsolidation(store, id, { extract: async ({ messages }, options) => {
    assert.equal(options.modelId, 'amazon.nova-lite-v1:0');
    return [{ message: 0, quote: messages[0].text, kind: 'Preference', title: 'Appearance', review: false },
      { message: 1, quote: messages[1].text, kind: 'Fact', title: 'Editor', review: true }];
  } });
  assert.deepEqual([result.added, result.skipped, result.proposed], [1, 1, 1]);
  assert.equal((await manage()).recent[0].title, 'Appearance');
  assert.equal((await manage()).suggestions[0].title, 'Editor');
  assert.equal((await captureStatement(store, id, 'Our team publishes weekly.', await grant())).status, 'pending');
  await send({ ...payload(['I design badges. I teach drawing.']), project, revision });
  const multi = await runConsolidation(store, id, { extract: async () => [
    { message: 1, quote: 'I design badges.', kind: 'Fact', title: 'Badges', review: false },
    { message: 1, quote: 'I teach drawing.', kind: 'Fact', title: 'Drawing', review: false },
  ] });
  assert.deepEqual([multi.added, multi.skipped], [2, 1]);
  const scope = { Codex: { projects: [project], projectless: false }, 'Claude Code': { projects: [], projectless: true } };
  const changed = await ownerSettings({ revision, scope, paused: false, includeExisting: true });
  await assert.rejects(ownerSettings({ revision, scope, paused: true }), { status: 409 });
  await assert.rejects(send(batch), { status: 409 });
  await assert.rejects(captureStatement(store, id, 'I prefer aisle seats.', await grant()), { status: 403 });
  const next = { ...batch, revision: changed.revision, project: null };
  await assert.rejects(send(next), { status: 409 });
  await assert.rejects(send({ ...next, project: 'b'.repeat(24) }), { status: 409 });
  assert.equal((await send({ ...next, provider: 'Claude Code' })).added, 3);
  const paused = await ownerSettings({ revision: changed.revision, scope, paused: true });
  assert.equal((await status()).active, false);
  await assert.rejects(send({ ...next, revision: paused.revision, project }), { status: 409 });
  const resumed = await ownerSettings({ revision: paused.revision, scope, paused: false });
  assert.ok((await status()).since >= now);
  await assert.rejects(send({ ...batch, revision: resumed.revision }), { status: 409 });
  const widened = await ownerSettings({ revision: resumed.revision, scope: allThreads(), paused: true, includeExisting: true });
  await ownerSettings({ revision: widened.revision, scope: allThreads(), paused: false });
  assert.equal((await status()).since, 0);
  await api.settings(owner, { id: native.id, enabled: false });
  assert.equal((await status()).active, true);
  assert.ok(!await fileAccess(store, await grant()));
  // Before independent approvals, file revocation also disabled the watcher.
  const db = records(store, id), key = 'capture#' + native.id;
  const legacy = await db.read(key);
  delete legacy.requiresFiles;
  await db.commit(await db.read('state'), [[key, legacy]]);
  assert.equal((await status()).active, false);
  await assert.rejects(send({ ...batch, revision: resumed.revision }), { status: 403 });
  if (cloud) await store.revokeRemoteConnection(native.id, Date.now());
  else store.revokeGrant(owner, native.id);
  await assert.rejects(ownerSettings(), { status: 404 });
});

for (const cloud of [false, true]) test('the organizer keeps named project membership across batches on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, grant, manage } = await fixture(t, cloud, 'edit');
  await manage(options);
  const stage = body => captureStatement(store, id, body, grant);
  assert.equal((await stage('Which project should we start?')).status, 'skipped');
  assert.equal((await stage('We are starting Project Atlas.')).status, 'pending');
  assert.equal((await stage('We are starting Project Beacon.')).status, 'pending');
  assert.equal((await manage(run)).lastRun.added, 2);
  for (const body of ['For Project Atlas, we chose PostgreSQL.', 'Next step for Project Atlas is to migrate invoices.',
    'For Project Beacon, we chose SQLite.']) assert.equal((await stage(body)).status, 'pending');
  const done = await manage(run);
  assert.equal(done.lastRun.added, 3);
  assert.equal(done.lastRun.linked, 3);
  const rows = await store.organizerRows(id);
  const atlas = rows.find(x => x.title === 'Project · Atlas');
  const children = atlas.links.filter(e => e.to === atlas.id && e.type === 'part_of').map(e => e.from);
  assert.deepEqual(rows.filter(row => children.includes(row.id)).map(row => row.body).sort(),
    ['For Project Atlas, we chose PostgreSQL.', 'Next step for Project Atlas is to migrate invoices.']);
});

for (const cloud of [false, true]) test('direct and rules-only capture agree on answer length and seat preferences on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, grant, manage } = await fixture(t, cloud);
  const capture = body => captureStatement(store, id, body, grant);
  const groups = [
    ['I prefer brief answers.', 'I  prefer short replies.', 'I prefer detailed responses.'],
    ['I prefer aisle seats.', 'I prefer an aisle seat.', 'I prefer window seats.'],
  ];
  for (const [text, similar, different] of groups) {
    const saved = await capture(text);
    assert.equal(saved.status, 'saved');
    assert.deepEqual(await capture(similar), { status: 'duplicate', id: saved.id });
    assert.deepEqual(await capture(different), { status: 'conflict', id: saved.id });
    assert.equal((await store.memory(id, saved.id)).body, text);
  }

  const { store: second, id: profile, grant: writer, manage: organize } = await fixture(t, cloud);
  const stage = body => captureStatement(second, profile, body, writer);
  await organize(options);
  assert.equal((await stage('I prefer aisle seats today.')).status, 'skipped');
  for (const text of groups.flat()) assert.equal((await stage(text)).status, 'pending');
  assert.equal((await organize()).pending, 6);
  const result = await organize(run);
  assert.equal(result.pending, 0);
  assert.equal(result.lastRun.added, 2);
  assert.equal(result.lastRun.duplicates, 2);
  assert.deepEqual(result.suggestions.map(s => s.action), ['contradicts', 'contradicts']);
  assert.deepEqual((await second.organizerRows(profile)).map(row => row.body).sort(), groups.map(([text]) => text).sort());
  assert.equal((await manage()).enabled, false);
});

test('the organizer still honors pre-index deletion records for direct preferences', async t => {
  const { store, id, grant, manage } = await fixture(t);
  await manage(options);
  const text = 'I prefer brief answers.';
  const db = records(store, id);
  const oldKey = 'organizer-forgot#' + stableId([id, 'i prefer brief answers']);
  await db.commit(await db.read('state'), [[oldKey, {}]]);
  assert.ok((await forgottenClaims(store, id))(text));
  assert.equal((await captureStatement(store, id, text, grant)).status, 'pending');
  assert.equal((await manage(run)).lastRun.added, 0);
  assert.equal((await store.organizerRows(id)).length, 0);
});

for (const cloud of [false, true]) test('save receipts commit with the original note or queue entry on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, other, grant, manage } = await fixture(t, cloud);
  const auto = (key, body) => saveRequest(store, grant, key, 'auto_save_memory', body);
  const capture = (key, body) => captureStatement(store, id, body, grant, auto(key, body));
  const manual = (key, input) => {
    const request = saveRequest(store, grant, key, 'remember', input);
    return cloud ? store.writeRemoteMemory(grant, input, undefined, request) : store.createAgentMemory('hash', input, request);
  };
  async function check(key, operation, expected) {
    const { fingerprint, ...ack } = await saveReceipt(store, grant, key);
    assert.match(fingerprint, /^[a-f0-9]{64}$/u);
    assert.deepEqual(ack, { operation, ...expected }); // No note text, grant or undo token.
  }
  const key = randomUUID(), statement = 'I prefer dark mode.';
  const saved = await capture(key, statement);
  const ack = { status: 'saved', id: saved.id };
  assert.ok(saved.receipt);
  await check(key, 'auto_save_memory', ack);
  assert.deepEqual(await auto(key, statement).prior(), ack);
  assert.deepEqual(await auto(key, 'I prefer aisle seats.').prior(), { status: 'mismatch' });
  assert.ok(!await saveReceipt(store, { ...grant, id: randomUUID() }, key));
  assert.ok(!await saveReceipt(store, { ...grant, profileId: other.id }, key));
  for (const [body, status] of [['I prefer dark theme.', 'duplicate'], ['I prefer light mode.', 'conflict'],
    ['I prefer dark mode today.', 'skipped']]) {
    const requestId = randomUUID();
    const result = await capture(requestId, body);
    assert.deepEqual(result, status === 'skipped' ? { status } : { status, id: saved.id });
    await check(requestId, 'auto_save_memory', result);
  }

  // Bypass the caller's preflight read to simulate a losing concurrent request.
  const collision = async write => {
    if (cloud) assert.equal(await write(), null);
    else await assert.rejects(async () => write(), /UNIQUE constraint failed/u);
  };
  const input = { title: 'Station', kind: 'Note', body: 'Use platform six.', deduplicate: true };
  assert.deepEqual(await saveRequest(store, grant, key, 'remember', input).prior(), { status: 'mismatch' });
  await collision(() => capture(key, 'I prefer aisle seats.'));
  await collision(() => manual(key, input));
  assert.deepEqual((await store.organizerRows(id)).map(row => row.id), [saved.id]);
  await check(key, 'auto_save_memory', ack);
  const first = randomUUID(), second = randomUUID();
  const memory = await manual(first, input);
  await check(first, 'remember', { status: 'saved', id: memory.id });
  assert.equal((await manual(second, input)).id, memory.id);
  await check(second, 'remember', { status: 'duplicate', id: memory.id });

  await manage(options);
  const queued = randomUUID(), text = 'I prefer aisle seats.';
  await assert.rejects(capture(key, text), cloud ? { status: 409 } : /UNIQUE constraint failed/u);
  assert.equal((await manage()).pending, 0);
  assert.deepEqual(await capture(queued, text), { status: 'pending' });
  assert.equal((await manage()).pending, 1);
  await check(key, 'auto_save_memory', ack);
  await check(queued, 'auto_save_memory', { status: 'pending' });
  assert.equal((await manage(run)).lastRun.added, 1);
  const final = await auto(queued, text).prior();
  assert.equal(final.status, 'saved');
  assert.equal((await store.memory(id, final.id)).body, text);
  await check(queued, 'auto_save_memory', final);
  const discarded = randomUUID();
  await capture(discarded, 'I prefer green tea.');
  await manage({ ...options, enabled: false });
  await check(discarded, 'auto_save_memory', { status: 'skipped' });
});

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
  const highlights = mapOverview((await projectPage(store, id, await store.graphPage(id))).items);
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

for (const cloud of [false, true]) test('cleanup archives only exact automatic copies and expired temporary notes on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage } = await fixture(t, cloud);
  const now = Date.now(), old = now - 10 * 86400000;
  const add = async (body, source = 'agent', at = old) => (await store.createMemory(id,
    { title: body, body, kind: 'Fact' }, source, source === 'user' ? 'Owner' : 'Codex · Sync · Memory organizer', at)).id;
  const exact = 'I use SQLite for Orchard.';
  const owner = await add(exact, 'user'), duplicate = await add(exact);
  const expired = await add('Today only, use the temporary desk.');
  const pinned = await add('Today only, use the blue chair.');
  const keep = [owner, pinned, await add('I use sqlite for Orchard.'), await add('Today only, use the red chair.', 'user'),
    await add('Today only, use the green chair.', 'agent', now), await add('I usually work from home today.')];
  assert.ok((await changeGraph(store, id, pinned, { action: 'status', status: 'pinned' })).ok);
  await manage(options);
  assert.equal((await runConsolidation(store, id, { scheduled: true })).archived, 2);
  for (const key of keep) assert.notEqual((await store.memory(id, key)).status, 'archived');
  for (const key of [expired, duplicate]) {
    assert.equal((await store.memory(id, key)).status, 'archived');
    const event = (await manage()).activity.find(row => row.memoryId === key);
    assert.ok(event.canUndo && event.action === 'archived');
    await manage({ action: 'undoActivity', id: event.id });
    assert.equal((await store.memory(id, key)).status ?? 'active', 'active');
  }
  assert.equal((await manage(run)).lastRun.archived, undefined);
  for (const key of [expired, duplicate]) assert.equal((await store.memory(id, key)).version, 1);
  // A concurrent archive of the keeper must leave the other copy usable.
  const newest = await add(exact, 'agent', now);
  const readRows = store.organizerRows.bind(store);
  t.mock.method(store, 'organizerRows', async profile => {
    const rows = await readRows(profile);
    for (const key of [owner, duplicate]) assert.ok((await changeGraph(store, id, key, { action: 'status', status: 'archived' })).ok);
    return rows;
  });
  await assert.rejects(runConsolidation(store, id), { status: 409 });
  assert.notEqual((await store.memory(id, newest)).status, 'archived');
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
  await send(payload([texts[40], 'I prefer dark mode.']));
  const result = await processInbox();
  assert.deepEqual([result.pending, result.added, result.rotated], [0, 1, 1]);
  const retried = await manage();
  assert.deepEqual(retried.suggestions.slice(0, 40).map(s => s.body), texts.slice(1));
  assert.deepEqual(retried.suggestions.slice(40), cleanup);
  assert.equal((await store.memory(id, retried.recent[0].id)).body, 'I prefer dark mode.');
  await assert.rejects(manage({ action: 'accept', id: suggestions[0].id }), { status: 409 });
});

for (const cloud of [false, true]) test('automatic summaries save independently of suggested links and resolve earlier uncertainty on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, send, enableFiles } = await fixture(t, cloud);
  await enableFiles();
  await manage({ ...options, model: true, modelOnly: true });
  const save = async (text, title, extra = {}) => {
    await send({ ...payload([text]), key: digest(randomUUID()) });
    return runConsolidation(store, id, { scheduled: true, extract: async ({ memories }) => [{
      message: 0, quote: text, kind: 'Workflow', title, review: false,
      ...extra, target: memories.findIndex(m => m.title === 'Project · Orchard'),
    }] });
  };
  await save('I work on Orchard.', 'Project · Orchard');
  const linked = await save('We use SQLite for Orchard.', 'Database · SQLite', { relation: 'part_of' });
  assert.deepEqual([linked.added, linked.linked, linked.pending], [1, 1, 0]);
  assert.equal((await manage()).suggestions.length, 0);
  const note = ['I teach Orchard design classes.', 'Teaching · Orchard design'];
  assert.equal((await save(...note, { review: true })).proposed, 1);
  const unresolved = (await manage()).suggestions[0];
  const related = await save(...note, { relation: 'related_to' });
  assert.deepEqual([related.added, related.linked, related.pending], [1, 0, 0]);
  const { recent, suggestions } = await manage();
  assert.deepEqual(suggestions.map(s => s.action), ['related_to']);
  assert.equal(recent[0].title, note[1]);
  assert.equal((await store.memory(id, recent[0].id)).body, note[0]);
  await assert.rejects(manage({ action: 'accept', id: unresolved.id }), { status: 409 });
  await manage({ action: 'dismiss', id: suggestions[0].id });
  assert.equal((await manage()).recent.length, 3);
  for (const relation of ['contradicts', 'supersedes', 'duplicate']) {
    const held = await save('I maintain Orchard group ' + relation + '.', 'Orchard group', { relation });
    assert.deepEqual([held.added, held.proposed], [0, 1]);
  }
  const uncertain = await save('I teach Orchard illustration.', 'Illustration', { relation: 'related_to', review: true });
  assert.deepEqual([uncertain.added, uncertain.proposed], [0, 1]);
  const fresh = await save('I teach Orchard illustration.', 'Illustration');
  assert.deepEqual([fresh.added, fresh.pending], [1, 0]);
  assert.ok(!(await manage()).suggestions.some(s => s.title === 'Illustration'));
  const quote = 'I teach Orchard typography.';
  await send(payload([quote + ' ' + quote]));
  const repeated = await runConsolidation(store, id, { extract: async () => [false, true].map(review =>
    ({ message: 0, quote, kind: 'Fact', title: 'Typography', review })) });
  assert.deepEqual([repeated.added, repeated.proposed], [0, 1]);
  await save('I prefer dark mode.', 'Appearance');
  const conflict = await save('I prefer light mode.', 'Appearance', { relation: 'related_to' });
  assert.deepEqual([conflict.added, conflict.proposed], [0, 1]);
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

test('a single turn with more conflicts than the suggestion limit cannot block a later fact', async t => {
  const { enableFiles, manage, send } = await fixture(t);
  await enableFiles();
  await manage(options);
  const dense = Array.from({ length: 58 }, (_, i) => 'I live in Town' + i + '.').join(' ');
  await send(payload([dense + ' I prefer dark mode.']));
  const batch = await manage(run);
  assert.equal(batch.pending, 0);
  assert.equal(batch.suggestions.length, 40);
  assert.equal(batch.lastRun.added, 2);
  assert.ok(batch.recent.some(row => /dark mode/iu.test(row.title)));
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

function configureModel(t) {
  process.env.MEMORY_CONSOLIDATION_MODEL = 'synthetic';
  t.after(() => { delete process.env.MEMORY_CONSOLIDATION_MODEL; });
}

for (const cloud of [false, true]) test('rules-only inbox and independent nightly analysis skip idle model calls on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, enableFiles, send } = await fixture(t, cloud);
  await enableFiles();
  for (const key of ['MEMORY_CONSOLIDATION_MODEL', 'MEMORY_PROFILE_MODEL']) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    delete process.env[key];
  }
  const analyze = { ...options, reflect: true };
  await assert.rejects(manage(analyze), { status: 400 });
  process.env.MEMORY_PROFILE_MODEL = 'us.amazon.ergo-1.0';
  const initial = await manage(options);
  assert.equal(initial.profileModelAvailable, true);
  assert.equal(initial.profileModelName, 'Amazon Ergo 1.0');
  assert.equal(initial.profileModelUS, true);
  assert.equal(initial.modelAvailable, false);
  assert.equal(initial.reflect, false);
  await assert.rejects(manage({ ...analyze, enabled: false }), { status: 400 });
  await assert.rejects(manage({ ...analyze, model: true }), { status: 400 });
  assert.equal((await manage(analyze)).model, false);
  process.env.MEMORY_CONSOLIDATION_MODEL = 'amazon.nova-lite-v1:0';
  assert.equal((await manage()).modelName, 'Amazon Nova Lite');
  await assert.rejects(manage({ ...analyze, autoPromote: true }), { status: 400 });
  let calls = 0;
  const organize = async entries => {
    calls++;
    assert.deepEqual(entries.map(e => e.body), ['I use SQLite for Orchard.']);
    return { groups: [{ title: 'Database · SQLite', topic: 'Workflows', members: [0] }], edges: [] };
  };
  const nightly = () => runConsolidation(store, id, { scheduled: true, organize, extract: () => assert.fail('paid extraction') });
  await nightly();
  assert.equal(calls, 0);
  await send(payload(['I use SQLite for Orchard.', 'We need to just test it.']));
  await nightly();
  await nightly();
  assert.equal(calls, 1);
  assert.equal((await readOverview(store, id)).entities[0].title, 'Database · SQLite');
  await manage(options);
  await assert.rejects(reflectProfile(store, id, { organize }), { status: 409 });
  await nightly();
  assert.equal(calls, 1);
  assert.equal((await readOverview(store, id)).entities[0].title, 'Database · SQLite for Orchard');
  delete process.env.MEMORY_PROFILE_MODEL;
  const fallback = await manage(analyze);
  assert.equal(fallback.profileModelName, 'Amazon Nova Lite');
  assert.equal(fallback.profileModelUS, false);
  assert.equal(fallback.model, false);
});

for (const cloud of [false, true]) test('profile analysis is scoped, reversible, grounded and versioned on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, other, manage, enableFiles, send } = await fixture(t, cloud);
  configureModel(t);
  await enableFiles();
  const overview = () => readOverview(store, id);
  const settings = { ...options, model: true, reflect: true };
  const create = (title, body, profile = id) => store.createMemory(profile, { title, body, kind: 'Fact' }, 'user', 'Test', Date.now());
  await create('Orchard tools', 'We deploy with CloudFront for Orchard.');
  const orchard = await create('Project · Orchard', 'I maintain Orchard.');
  await create('Work', 'I work on Snowfall.', other.id);
  await create('Private', 'Email me at avery@example.test.');
  const old = await create('Hidden', 'I used to work on Atlas.');
  await store.updateGraph(id, [{ id: old.id, createdAt: old.createdAt, version: 1, graphVersion: 0, links: [], status: 'archived' }]);
  assert.deepEqual(await overview(), { enabled: false });
  await manage({ ...options, model: true });
  await assert.rejects(manage({ action: 'reflect' }), { status: 409 });
  await assert.rejects(manage({ ...options, autoPromote: true }), { status: 400 });
  await manage(settings);
  const text = 'My studio specializes in accessible design.';
  await send(payload([text]));
  let calls = 0;
  const organize = async entries => {
    calls++;
    assert.equal(entries.length, 3);
    for (const e of entries) assert.deepEqual(Object.keys(e).sort(), ['body', 'kind', 'title']);
    assert.doesNotMatch(JSON.stringify(entries), /Snowfall|Atlas|Private|example.test/u);
    const idx = fragment => entries.findIndex(e => e.body.includes(fragment));
    return { groups: [
      { title: 'Project · Orchard', topic: 'Projects', members: [idx('maintain')] },
      { title: 'Workflow · CloudFront', topic: 'Workflows', members: [idx('deploy')] },
      { title: 'Fact · accessible design', topic: 'Facts', members: [idx('studio')] },
    ], edges: [{ from: idx('deploy'), to: idx('maintain'), type: 'part_of' }] };
  };
  const extract = async () => [{ message: 0, quote: text, kind: 'Fact', title: 'Studio · Accessible design' }];
  await runConsolidation(store, id, { scheduled: true, extract, organize });
  await runConsolidation(store, id, { scheduled: true, extract, organize });
  assert.equal(calls, 1);
  const config = await records(store, id).read('organizer');
  assert.doesNotMatch(JSON.stringify(config.reflections), /CloudFront|design|Orchard/u);
  assert.equal(config.lastReflection.entries, 3);
  const first = await overview();
  assert.equal(first.entities.find(e => e.provisional).title, 'Fact · accessible design');
  assert.equal(first.entities.length, 3);
  assert.equal(first.edges.length, 1);
  assert.equal(first.edges[0].confirmed, false);
  assert.equal(first.activity[0].proposed, 1);
  assert.equal((await store.graphPage(id)).items.length, 4);
  assert.deepEqual(await readOverview(store, other.id), { enabled: false });
  const confirm = { action: 'confirmLink', id: first.edges[0].id };
  await assert.rejects(organizer(store, other.id, confirm), { status: 409 });
  await manage(confirm);
  await assert.rejects(manage(confirm), { status: 409 });
  const second = await overview();
  assert.equal(second.edges[0].confirmed, true);
  assert.equal((await projectPage(store, id, await store.graphPage(id))).items.filter(e => e.links?.length).length, 2);
  assert.equal(second.edges[0].to, orchard.id);
  await manage({ action: 'dismiss', id: first.entities.find(e => e.provisional).id });
  assert.equal((await overview()).entities.length, 2);
  await manage(options);
  assert.equal((await records(store, id).read('organizer')).reflections, undefined);
  assert.equal((await overview()).edges[0].confirmed, true);
});

test('overview groups project aliases, keeps stale edits out and never joins by a shared tool', async t => {
  const { store, id, manage } = await fixture(t);
  await manage(options);
  const create = (title, body) => store.createMemory(id, { kind: 'Fact', title, body }, 'user', 'Test', 1);
  create('Project · Orchard', 'I maintain Orchard.');
  create('Project · Orchard', 'I work on Orchard.');
  create('Project · Orchard Hill', 'I work on Orchard Hill.');
  const atlas = create('Project · Atlas', 'I work on Atlas.');
  create('Database · SQLite', 'We use SQLite for Orchard.');
  create('Storage · SQLite', 'We use SQLite for Atlas.');
  create('Ambiguous', 'Orchard and Atlas share a tool.');
  const overview = () => readOverview(store, id);
  const first = await overview();
  assert.equal(first.entities.length, 6);
  assert.equal(first.entities.find(e => e.title === 'Project · Orchard').evidence.length, 2);
  assert.equal(first.entities.find(e => e.id === atlas.id).dormant, true);
  assert.equal(first.edges.length, 2);
  const edge = first.edges.find(e => e.to === atlas.id);
  await manage({ action: 'dismissLink', id: edge.id });
  assert.equal((await overview()).edges.length, 1);
  await assert.rejects(manage({ action: 'confirmLink', id: edge.id }), { status: 409 });
  store.editMemory(id, atlas.id, { version: 1, title: 'Project · Astra', body: 'I work on Astra.', kind: 'Fact' }, Date.now(), 'Test');
  assert.equal((await overview()).edges.length, 1);
});

test('profile pass checks consent on every call, fails closed on edits, and rotates a bounded window', async t => {
  const { store, id, manage } = await fixture(t);
  configureModel(t);
  const settings = { ...options, model: true, reflect: true };
  await manage(settings);
  const notes = Array.from({ length: 72 }, (_, i) => store.createMemory(id,
    { title: 'Subject ' + i, body: 'Study ' + i, kind: 'Fact' }, 'user', 'Test', i + 1));
  const seen = new Set();
  const organize = async entries => {
    assert.ok(entries.length <= 60);
    entries.forEach(e => seen.add(e.title));
    return { groups: [], edges: [] };
  };
  await reflectProfile(store, id, { organize });
  await reflectProfile(store, id, { organize });
  assert.equal(seen.size, 72);
  await assert.rejects(reflectProfile(store, id, { organize: async entries => {
    store.editMemory(id, notes.at(-1).id, { version: 1, title: 'Changed', body: 'Edited', kind: 'Fact' }, Date.now(), 'Test');
    return organize(entries);
  } }), { status: 409 });
  await assert.rejects(reflectProfile(store, id, { organize: async entries => {
    await manage(options);
    return organize(entries);
  } }), { status: 409 });
  assert.equal((await manage()).lastReflection, null);
});

test('corroboration needs two different saved conversations, supports undo, and respects a rejection', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, id, manage, grant, enableFiles } = await fixture(t);
  await enableFiles();
  configureModel(t);
  await manage({ ...options, model: true, autoPromote: true });
  const api = library(store, id, 'Codex · Sync · Desktop', grant);
  const text = 'My studio specializes in accessible design.';
  const message = { role: 'user', text };
  const extract = async ({ messages }) => messages.map((_, message) => ({
    message, quote: text, kind: 'Fact', title: 'Studio · Accessible design',
  }));
  const process = () => runConsolidation(store, id, { extract });
  const { conversation } = await api.saveConversation({ title: 'A', messages: [message, message] });
  await process();
  assert.equal((await manage()).suggestions.length, 1);
  assert.equal(store.graphPage(id).items.length, 0);
  await api.saveConversation({ title: 'A', id: conversation.id, version: 1, messages: [message] });
  await process();
  assert.equal(store.graphPage(id).items.length, 0);
  t.mock.timers.tick(1000);
  await api.saveConversation({ title: 'B', messages: [message] });
  const run = await process();
  assert.equal(run.promoted, 1);
  assert.equal(run.added, 1);
  assert.equal((await manage()).suggestions.length, 0);
  const row = store.graphPage(id).items[0];
  await manage({ action: 'undo', id: row.id });
  assert.equal(store.memory(id, row.id).status, 'archived');
  await api.saveConversation({ title: 'C', messages: [message] });
  assert.equal((await process()).added, 0);
});

test('dismissing a proposed project link in either view keeps both views in sync', async t => {
  const { store, id, manage, send } = await fixture(t);
  const notes = ['I work on Orchard.', 'We use SQLite for Orchard.', 'We use SwiftUI for Orchard.']
    .map((body, i) => ({ title: body, body, kind: i ? 'Workflow' : 'Fact', provider: 'Codex', at: null }));
  await send({ action: 'notes', notes });
  await manage(options);
  const overview = () => readOverview(store, id);
  assert.equal((await manage(run)).suggestions.length, 2);
  const { edges } = await overview();
  assert.equal(edges.length, 2);
  const { suggestions } = await manage({ action: 'dismissLink', id: edges[0].id });
  assert.equal(suggestions.length, 1);
  assert.equal((await overview()).edges.length, 1);
  await manage({ action: 'dismiss', id: suggestions[0].id });
  assert.equal((await manage(run)).suggestions.length, 0);
  assert.equal((await overview()).edges.length, 0);
  assert.equal(store.graphPage(id).items.length, 3);
});

test('an imported conversation split across storage pages cannot corroborate itself', async t => {
  const { store, id, manage, send, enableFiles } = await fixture(t);
  await enableFiles();
  configureModel(t);
  await manage({ ...options, model: true, autoPromote: true });
  const text = 'My studio specializes in accessible design.';
  const process = () => runConsolidation(store, id, { extract: async () => [
    { message: 0, quote: text, kind: 'Fact', title: 'Studio · Accessible design' },
  ] });
  const append = (n, messages) => send({ action: 'messages', key: digest('long-chat'), title: 'Design', provider: 'Codex',
    messages: messages.map((m, i) => ({ ...m, at: n + i + 10, key: digest(String(n + i)) })) });
  const message = { role: 'user', text };
  await append(0, [message]);
  await process();
  for (let n = 1; n < 100; n += 20) {
    await append(n, Array(Math.min(100 - n, 20)).fill({ role: 'assistant', text: 'A response.' }));
  }
  await append(100, [message]);
  assert.equal((await records(store, id).list('history-thread#')).length, 2);
  assert.equal((await process()).added, 0);
  assert.equal((await manage()).suggestions.length, 1);
  assert.equal(store.graphPage(id).items.length, 0);
});

test('evicting old overview windows does not keep billing for an unchanged large profile', async t => {
  const { store, id, manage } = await fixture(t);
  configureModel(t);
  await manage({ ...options, model: true, reflect: true });
  const rows = Array.from({ length: 525 }, (_, i) => store.createMemory(id,
    { title: 'Subject ' + i, body: 'Study ' + i, kind: 'Fact' }, 'user', 'Test', i + 1));
  const seen = new Set();
  let runs = 0;
  const organize = async entries => {
    runs++;
    entries.forEach(e => seen.add(e.title));
    return { groups: [], edges: [] };
  };
  const sweep = () => reflectProfile(store, id, { scheduled: true, organize });
  for (let n = 0; n < 11; n++) await sweep();
  assert.equal(runs, 9);
  assert.equal(seen.size, rows.length);
  assert.equal((await records(store, id).read('organizer')).reflections.length, 8);
  store.editMemory(id, rows[0].id, { version: 1, title: 'Revised', body: 'New subject', kind: 'Fact' }, Date.now(), 'Test');
  await sweep();
  assert.ok(seen.has('Revised'));
});

test('unsupported generated labels and one-off requests remain in Review without cluttering Overview', async t => {
  const { store, id, manage, send, enableFiles } = await fixture(t);
  await enableFiles();
  configureModel(t);
  await manage({ ...options, model: true });
  const messages = ['We need to just test it.', 'I write web applications.', 'I teach physics.'];
  const titles = ['Workflow · test', 'Project · Invented', 'Teaching · physics'];
  await send(payload(messages));
  await runConsolidation(store, id, { extract: async () => messages.map((quote, message) => ({
    quote, message, kind: 'Fact', title: titles[message],
  })) });
  assert.equal((await manage()).suggestions.length, 3);
  const overview = await readOverview(store, id);
  assert.deepEqual(overview.entities.map(item => item.title), ['Teaching · physics']);
  assert.equal(overview.entities[0].provisional, true);
  assert.equal(store.graphPage(id).items.length, 0);
});

test('matching text cannot promote an invented heading, a temporary fact, or a conflict', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, id, manage, grant, enableFiles } = await fixture(t);
  await enableFiles();
  configureModel(t);
  await manage({ ...options, model: true, autoPromote: true });
  store.createMemory(id, { title: 'Studio · architecture', body: 'My studio specializes in architecture.', kind: 'Fact' },
    'user', 'Owner', Date.now());
  const messages = ['I teach physics.', 'I teach history today.', 'My studio specializes in accessible design.'];
  const titles = ['Company · physics', 'Teaching · history today', 'Studio · accessible design'];
  const extract = async () => messages.map((quote, message) => ({ message, quote, kind: 'Fact', title: titles[message] }));
  const api = library(store, id, 'Codex · Sync · Desktop', grant);
  for (const title of ['A', 'B']) {
    t.mock.timers.tick(1000);
    await api.saveConversation({ title, messages: messages.map(text => ({ role: 'user', text })) });
    assert.equal((await runConsolidation(store, id, { extract })).added, 0);
  }
  assert.deepEqual((await manage()).suggestions.map(s => s.action), ['save', 'save', 'contradicts']);
  assert.equal(store.graphPage(id).items.length, 1);
});

test('turning off analysis during the last evidence read stops the outgoing request', async t => {
  const { store, id, manage } = await fixture(t);
  configureModel(t);
  await manage({ ...options, model: true, reflect: true });
  store.createMemory(id, { title: 'Project · Orchard', kind: 'Fact', body: 'I maintain Orchard.' }, 'user', 'Test', 1);
  const read = store.organizerRows.bind(store);
  let reads = 0, requests = 0;
  store.organizerRows = async scope => {
    if (++reads === 2) await manage(options);
    return read(scope);
  };
  await assert.rejects(reflectProfile(store, id, { organize: async () => {
    requests++;
    return { groups: [], edges: [] };
  } }), { status: 409 });
  assert.equal(requests, 0);
  assert.equal((await manage()).reflect, false);
});

for (const cloud of [false, true]) test('explicit updates are scoped, reversible and revision guarded on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, grant, other } = await fixture(t, cloud, 'edit');
  await manage({ ...options, modelOnly: true, model: true });
  const submit = async (text, review = false) => {
    const request = saveRequest(store, grant, randomUUID(), 'auto_save_memory', text);
    assert.equal((await captureStatement(store, id, text, grant, request)).status, 'pending');
    await runConsolidation(store, id, { extract: async () => [{ message: 0, quote: text, title: text, kind: 'Preference', review }] });
    return request.prior();
  };
  const first = await submit('I prefer dark mode.');
  assert.equal(first.status, 'saved');
  await new Promise(resolve => setTimeout(resolve, 5)); // A correction must be strictly newer.
  const update = await submit('I now prefer light mode.', true);
  assert.equal(update.status, 'saved');
  const [latest, earlier] = (await manage()).activity;
  assert.equal(latest.action, 'updated');
  assert.ok(latest.canUndo && !earlier.canUndo);
  assert.equal((await store.memory(id, first.id)).status, 'superseded');
  assert.equal(latest.previousTitle, 'I prefer dark mode.');
  const undo = { action: 'undoActivity', id: latest.id };
  await assert.rejects(organizer(store, other.id, undo), { status: 409 });
  await assert.rejects(manage({ ...undo, id: earlier.id }), { status: 409 });
  assert.ok((await manage(undo)).activity[0].undone);
  assert.equal((await store.memory(id, update.id)).status, 'archived');
  assert.equal((await store.memory(id, first.id)).status ?? 'active', 'active');
  await assert.rejects(manage(undo), { status: 409 });
  const third = await submit('I prefer Vim.');
  const saved = (await manage()).activity[0];
  await changeGraph(store, id, third.id, { action: 'status', status: 'pinned' });
  assert.equal((await submit('I now prefer Emacs.')).status, 'conflict');
  assert.equal((await store.memory(id, third.id)).status, 'pinned');
  await assert.rejects(manage({ ...undo, id: saved.id }), { status: 409 });
});

for (const cloud of [false, true]) test('agents can inspect visible changes and undo a confirmed correction with current edit rights on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, grant, other } = await fixture(t, cloud, 'edit');
  await manage({ ...options, modelOnly: true, model: true });
  for (const text of ['I live in Denver.', 'I now live in Seattle.']) {
    await captureStatement(store, id, text, grant);
    await runConsolidation(store, id, { extract: async () => [
      { message: 0, quote: text, title: text, kind: 'Fact', review: false },
    ] });
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const { changes } = await recentChanges(store, id);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].title, 'I now live in Seattle.');
  assert.doesNotMatch(JSON.stringify(changes), /Denver|previous|canUndo|body/u);
  assert.deepEqual((await recentChanges(store, other.id)).changes, []);
  const preview = await recentChanges(store, id, { editable: true, limit: 1 });
  assert.ok(preview.partial);
  const [event] = preview.changes;
  assert.ok(event.canUndo && event.previousTitle === 'I live in Denver.');
  const editor = { connection: grant, hash: 'hash', matches: row => row.id === event.memoryId };
  const undo = requester => undoActivity(store, id, event.id, requester);
  await assert.rejects(undo({ ...editor, matches: () => false }), { status: 409 });
  await assert.rejects(undo({ ...editor, connection: { ...grant, permission: 'read' } }), { status: 409 });
  await assert.rejects(undo({ ...editor, connection: { ...grant, id: randomUUID() } }), { status: 409 });
  await manage({ ...options, enabled: false });
  assert.equal((await undo(editor)).restoredId, event.previousId);
  assert.deepEqual((await recentChanges(store, id)).changes.map(c => c.title), ['I live in Denver.']);
  await assert.rejects(undo(editor), { status: 409 });
});

for (const cloud of [false, true]) test('Forget removes a correction pair and restores it together on ' +
  (cloud ? 'DynamoDB' : 'SQLite'), { skip: cloud && !endpoint }, async t => {
  const { store, id, manage, grant, other } = await fixture(t, cloud, 'edit');
  await manage({ ...options, modelOnly: true, model: true });
  const submit = async text => {
    const req = saveRequest(store, grant, randomUUID(), 'auto_save_memory', text);
    assert.equal((await captureStatement(store, id, text, grant, req)).status, 'pending');
    await runConsolidation(store, id, { extract: async () => [{ message: 0, quote: text, title: text, kind: 'Fact', review: false }] });
    return (await req.prior()).id;
  };
  const old = await submit('I live in Denver.');
  await new Promise(resolve => setTimeout(resolve, 5));
  const current = await submit('I now live in Seattle.');
  const read = key => store.memory(id, key, true);
  const note = await read(current);
  const info = await correctionFor(store, id, note);
  assert.equal(info.previous.id, old);
  const expected = { ...revision(note), forget: true, previous: info.previous };
  await assert.rejects(removeMemory(store, id, current, { ...expected, previous: { ...info.previous, id: current } }), { status: 409 });
  assert.ok(await read(old));
  const removed = await removeMemory(store, id, current, expected);
  assert.ok(!await read(current) && !await read(old));
  assert.equal((await listTrash(store, id)).items[0].previousTitle, 'I live in Denver.');
  const restore = { action: 'restore', id: removed.id };
  await assert.rejects(changeTrash(store, other.id, restore), { status: 404 });
  for (const city of ['Seattle', 'Denver']) {
    assert.equal((await store.autoSave(id, 'I live in ' + city + '.', 'Codex', grant)).status, 'skipped');
  }
  assert.equal((await changeTrash(store, id, restore)).skipped, 0);
  assert.equal((await read(old)).status, 'superseded');
  assert.deepEqual((await read(current)).links, note.links);
  await assert.rejects(removeMemory(store, id, current, expected), { status: 409 });
  await removeMemory(store, id, current, { ...revision(await read(current)), forget: true });
  assert.equal((await read(old)).status, 'archived');
});

test('a change from a write-only grant cannot supersede another fact', async t => {
  const { store, id, manage, grant } = await fixture(t);
  await manage({ ...options, modelOnly: true, model: true });
  for (const text of ['I live in London.', 'I now live in Toronto.']) {
    await new Promise(resolve => setTimeout(resolve, 5));
    await captureStatement(store, id, text, grant);
    await runConsolidation(store, id, { extract: async () => [{ message: 0, quote: text, title: text, kind: 'Fact', review: false }] });
  }
  assert.deepEqual((await manage()).activity.map(r => r.action), ['saved']);
  assert.equal((await manage()).suggestions[0].action, 'supersedes');
});
