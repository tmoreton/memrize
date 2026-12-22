import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { backupRoute } from '../src/backup.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { listProjects } from '../src/projects.js';
import { changeGraph } from '../src/memory-graph.js';
import { LocalSkills } from '../src/skills.js';
import { library, chunkBytes } from '../src/files.js';
import { records } from '../src/file-storage.js';
import { backupCheckpoint, createBackup, inspectBackup } from '../public/backup.js';
import { checkBackup } from '../scripts/check-backup.mjs';

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'memrize-test-'));
  const store = new Store(':memory:');
  store.skills = new LocalSkills(folder);
  const session = token(), now = Date.now();
  store.initialInvite('backup@example.test', 'invite', now, now + 600000);
  const user = store.acceptInvite('invite', 'private-password-hash', digest(session), now, now + 600000);
  const [profile, other] = store.profiles(user.id);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  async function api(path, method, data, overrides) {
    const body = JSON.stringify(data);
    assert.ok(!body || Buffer.byteLength(body) < 4 * 1024 * 1024);
    const response = await fetch(base + '/api' + path, {
      method, body, headers: { Origin: base, Cookie: 'memory_session=' + session, 'Content-Type': 'application/json', ...overrides },
    });
    const text = await response.text();
    assert.ok(Buffer.byteLength(text) < 4 * 1024 * 1024);
    const result = response.status === 204 ? null : JSON.parse(text);
    if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
    return result;
  }
  return { api, profile, other, user, store };
}

const input = title => ({ title, body: title + ' details', kind: 'Workflow' });
const base64 = text => Buffer.from(text).toString('base64');
const route = profile => '/profiles/' + profile.id + '/backup';

test('portable backup remaps project membership beyond the ordinary graph limit', async t => {
  const { api, profile, other, store } = await fixture(t);
  const project = store.createMemory(profile.id, input('Project · Archive'), 'user', 'Test', 1);
  for (let i = 0; i < 30; i++) {
    const member = store.createMemory(profile.id, input('Item ' + i), 'user', 'Test', 2 + i);
    const edge = { action: 'link', type: 'part_of', from: member.id, to: project.id };
    assert.ok((await changeGraph(store, profile.id, member.id, edge)).ok);
  }
  const archive = await createBackup(api, profile);
  const preview = await inspectBackup(api, other, archive);
  assert.equal(preview.counts.links, 30);
  const target = await preview.restore('Project restore');
  const { projects } = await listProjects(store, target.id);
  assert.equal(projects.length, 1);
  assert.notEqual(projects[0].id, project.id);
  assert.equal(projects[0].count, 30);
});

test('portable profile round trip keeps history, statuses, links, file revisions, conversations and skills private', async t => {
  const { api, profile, user, store, other } = await fixture(t);
  const now = Date.now();
  const note = store.createMemory(profile.id, input('Original'), 'agent', 'Assistant', now);
  const plan = store.editMemory(profile.id, note.id, { ...input('Plan'), version: 1 }, now + 1, 'Editor');
  const prior = store.createMemory(profile.id, input('Previous'), 'user', user.email, now);
  const archived = store.createMemory(profile.id, input('Old'), 'user', user.email, now);
  for (const [row, status] of [[archived, 'archived'], [plan, 'pinned']]) {
    assert.ok((await changeGraph(store, profile.id, row.id, { action: 'status', status })).ok);
  }
  const link = { action: 'link', type: 'supersedes', from: plan.id, to: prior.id };
  assert.ok((await changeGraph(store, profile.id, plan.id, link)).ok);
  for (let i = 0; i < 23; i++) {
    const memory = store.createMemory(profile.id, input('Memory ' + i), 'user', 'Owner', now);
    assert.ok((await changeGraph(store, profile.id, plan.id, { ...link, type: 'related_to', to: memory.id })).ok);
  }
  store.createMemory(other.id, input('Other private memory'), 'user', user.email, now);
  store.createGrant(profile.id, { label: 'Do not copy this grant', permission: 'edit' }, 'secret-grant-hash', now, now + 600000);
  const files = library(store, profile.id, 'Assistant');
  await files.settings(user.id, { retentionDays: 90 });
  const { file } = await files.saveFile({ name: 'report.md', data: base64('draft'), memoryIds: [prior.id] },
    { sourceId: randomUUID(), url: 'https://private.example.test/private-source' });
  await files.saveFile({ name: 'report.md', data: base64('approved'), id: file.id, version: 1 });
  await files.link(file.id, { memoryIds: [plan.id], version: 2 });
  const refs = version => [{ id: file.id, version, role: version === 1 ? 'referenced' : 'generated' }];
  const { conversation } = await files.saveConversation({ title: 'Flight plan', messages: [
    { role: 'user', text: 'Read this', files: refs(1), memoryIds: [plan.id] },
    { role: 'assistant', text: 'Done', files: refs(2) },
  ] });
  for (const text of ['first', 'updated']) {
    await store.skills.publish(user.id, profile.id, { name: 'trip', files: [
      { path: 'SKILL.md', data: base64('---\nname: trip\ndescription: Plan a trip\n---\n' + text) },
    ] });
  }
  const original = await createBackup(api, profile);
  const raw = await original.text();
  assert.doesNotMatch(raw, /Other private memory|Do not copy|private-password|private-source|secret-grant|stashRef|access#|embedding|object|autoReceipt/);
  const preview = await inspectBackup(api, other, original);
  assert.deepEqual(preview.counts, { memories: 26, versions: 27, links: 24, files: 1, revisions: 2,
    bytes: 13, conversations: 1, messages: 2, skills: 2 });
  assert.equal(store.profiles(user.id).length, 2);
  await assert.rejects(preview.restore(profile.name), { status: 409 });
  const target = await preview.restore('Restored');
  assert.notEqual(target.id, profile.id);
  assert.equal(await records(store, target.id).read('restore'), undefined);
  const restored = store.exportPage(target.id).items;
  const [after, old, hidden] = ['Plan', 'Previous', 'Old'].map(title => restored.find(m => m.title === title));
  assert.notEqual(after.id, plan.id);
  assert.equal(after.status, 'pinned');
  assert.equal(old.status, 'superseded');
  assert.equal(hidden.status, 'archived');
  assert.equal(after.links.length, 24);
  assert.deepEqual(old.links, [{ from: after.id, to: old.id, type: 'supersedes' }]);
  assert.deepEqual(store.history(target.id, after.id), store.history(profile.id, plan.id));
  assert.deepEqual(store.grants(user.id).map(g => g.profileId), [profile.id]);
  const restoredFiles = library(store, target.id);
  const { files: [restoredFile], retentionDays } = await restoredFiles.files('approved');
  assert.equal(retentionDays, 90);
  assert.equal(restoredFile.expiresAt, file.expiresAt);
  assert.deepEqual(restoredFile.memoryIds, [after.id]);
  const draft = await restoredFiles.download(restoredFile.id, 1);
  assert.equal(draft.data, base64('draft'));
  assert.deepEqual(draft.file.memoryIds, [old.id]);
  assert.equal((await restoredFiles.download(restoredFile.id)).data, base64('approved'));
  const { conversations: [thread] } = await restoredFiles.conversations();
  assert.notEqual(thread.id, conversation.id);
  assert.deepEqual(thread.messages.map(m => m.files[0]), [1, 2].map(v => ({ ...refs(v)[0], id: restoredFile.id })));
  assert.deepEqual(thread.messages[0].memoryIds, [after.id]);
  assert.deepEqual(await store.skills.list(user.id, target.id), await store.skills.list(user.id, profile.id));
  assert.equal(store.profiles(user.id).length, 3);
});

test('export rejects concurrent changes to memory pages, including history and graph-only edits', async t => {
  const { api, profile, store } = await fixture(t);
  const create = title => store.createMemory(profile.id, input(title), 'user', 'Owner', Date.now());
  async function interrupted(change) {
    let changed = false;
    const duringExport = async (path, method, body) => {
      const result = await api(path, method, body);
      if (!changed && body.action === 'memories' && !result.next) {
        changed = true;
        await change();
      }
      return result;
    };
    await assert.rejects(createBackup(duringExport, profile), /profile changed/i);
  }
  await interrupted(() => create('First memory'));
  for (let i = 0; i < 12; i++) create('Item ' + i);
  const [first, second] = store.exportPage(profile.id).items;
  await interrupted(() => store.editMemory(profile.id, first.id, { ...input('Edited'), version: 1 }, Date.now(), 'Owner'));
  await interrupted(() => changeGraph(store, profile.id, first.id, { action: 'status', status: 'pinned' }));
  await interrupted(() => changeGraph(store, profile.id, first.id, {
    action: 'link', from: first.id, to: second.id, type: 'related_to',
  }));
  await interrupted(() => store.deleteMemory(profile.id, second.id));
  const stable = await inspectBackup(api, profile, await createBackup(api, profile));
  assert.equal(stable.counts.memories, 12);
  assert.equal(stable.counts.versions, 13);
});

test('corruption, absent ownership, wrong origin, existing targets, altered pages and replay are rejected', async t => {
  const { api, profile, store, user } = await fixture(t);
  store.createMemory(profile.id, input('Sample'), 'user', 'Owner', Date.now());
  await library(store, profile.id).saveFile({ name: 'draft.txt', data: base64('hello') });
  const text = await (await createBackup(api, profile)).text();
  for (const bad of [text.replace('Sample', 'Edited'), text.replace(base64('hello'), base64('other')), text.slice(0, -2)]) {
    await assert.rejects(inspectBackup(api, profile, new Blob([bad])), /incomplete|checksum/i);
  }
  const send = (body, headers, target = profile) => api(route(target), 'POST', body, headers);
  await assert.rejects(send({ action: 'inventory' }, { Origin: 'https://example.test' }), { status: 403 });
  await assert.rejects(send({ action: 'inventory' }, { Cookie: '' }), { status: 401 });
  await assert.rejects(send({ action: 'inventory' }, {}, { id: randomUUID() }), { status: 404 });
  await assert.rejects(send({ action: 'begin', name: 'Taken', profileId: profile.id, retentionDays: 0, root: digest('end') }), { status: 400 });
  const page = JSON.parse(text.split('\n')[1]);
  await assert.rejects(send({ action: 'validate', page: { ...page, grants: [] } }), { status: 400 });
  assert.equal(store.profiles(user.id).length, 2);
  const next = digest('end');
  const created = await send({ action: 'begin', name: 'New', retentionDays: 0, root: digest(digest(JSON.stringify(page)) + next) });
  const apply = (payload, target = created.profile) => send({ token: created.token, ...payload }, {}, target);
  const restore = { action: 'restore', page, next };
  await assert.rejects(apply(restore, profile), { status: 403 });
  await assert.rejects(apply({ action: 'finish' }), { status: 409 });
  await assert.rejects(apply({ ...restore, next: digest('fake') }), { status: 409 });
  await apply(restore);
  await assert.rejects(apply(restore), { status: 409 });
  await apply({ action: 'finish' });
  await assert.rejects(apply(restore), { status: 403 });
});

test('encrypted downloads resume from encrypted browser storage and authenticate every frame before validation', async t => {
  const { api, profile, other, store } = await fixture(t);
  const passphrase = 'synthetic battery test passphrase';
  store.createMemory(profile.id, input('Sample for encryption'), 'user', 'Owner', Date.now());
  await library(store, profile.id).saveFile({ name: 'private.bin', data: Buffer.alloc(1200000, 41).toString('base64') });
  // A fresh Cache handle simulates reopening the page. No storage permission
  // or credential is needed to inspect the bytes that remain on disk.
  const saved = new Map();
  const storage = {
    async open(name) {
      if (!saved.has(name)) saved.set(name, new Map());
      const map = saved.get(name);
      return { match: id => map.get(id)?.clone(), put: (id, response) => map.set(id, response) };
    },
    delete: name => saved.delete(name),
  };
  let files = 0, memories = 0;
  async function interrupt(path, method, body) {
    assert.ok(!JSON.stringify(body).includes(passphrase));
    if (body.action === 'file') files++;
    if (body.action === 'memories' && ++memories === 2) throw new Error('Interrupted');
    return api(path, method, body);
  }
  const download = async (phrase, source = profile) => createBackup(interrupt, source, undefined,
    { passphrase: phrase, checkpoint: await backupCheckpoint(source, phrase, storage) });
  await assert.rejects(download(passphrase), /Interrupted/);
  assert.equal(files, 1);
  assert.equal(saved.size, 1);
  for (const row of [...saved.values()][0].values()) {
    assert.doesNotMatch(await row.clone().text(), /Sample for encryption|private.bin|synthetic battery/);
  }
  assert.equal(await (await backupCheckpoint(other, passphrase, storage)).get('inventory'), undefined);
  await assert.rejects(download('different phrase'), /passphrase/);
  const archive = await download(passphrase);
  assert.equal(files, 1);
  assert.equal(memories, 3);
  assert.equal(saved.size, 1); // Only the unrelated profile's empty cache remains.
  assert.doesNotMatch(await archive.text(), /Sample for encryption|private.bin|synthetic battery/);
  let checks = 0;
  const validate = async (...args) => { checks++; return api(...args); };
  await assert.rejects(inspectBackup(validate, profile, archive), /passphrase/);
  await assert.rejects(inspectBackup(validate, profile, archive, undefined, { passphrase: 'different phrase' }), /passphrase/);
  for (const tampered of [archive.slice(0, -1), archive.slice(0, 32 + 1024 * 1024 + 16)]) {
    await assert.rejects(inspectBackup(validate, profile, tampered, undefined, { passphrase }), /passphrase/);
  }
  assert.equal(checks, 0);
  const preview = await inspectBackup(validate, profile, archive, undefined, { passphrase });
  assert.equal(preview.counts.bytes, 1200000);
  assert.equal(preview.counts.memories, 1);
  assert.equal(checks, 2);
  const restored = await preview.restore('Recovered');
  assert.equal(store.exportPage(restored.id).items[0].title, 'Sample for encryption');
});

test('resume uses the exact profile, archive and committed cursor and rotates the old secret', async t => {
  const { api, store, profile, other, user } = await fixture(t);
  for (let i = 0; i < 12; i++) store.createMemory(profile.id, input('Recover ' + i), 'user', 'Owner', Date.now());
  const archive = await createBackup(api, profile);
  let saved;
  const interrupt = async (path, method, body) => {
    const result = await api(path, method, body);
    if (body.action === 'restore') {
      saved = { path, body };
      throw new Error('Lost response');
    }
    return result;
  };
  const plan = await inspectBackup(interrupt, other, archive);
  await assert.rejects(plan.restore('Partial'), /Lost response/);
  const partial = store.profiles(user.id).find(row => row.name === 'Partial');
  assert.equal(store.exportPage(partial.id).items.length, 10);
  const db = records(store, partial.id);
  const marker = db.read('restore');
  await assert.rejects(api(saved.path, 'POST', { action: 'resume', root: marker.root, archive: digest('wrong') }), { status: 409 });
  await assert.rejects(api(route(other), 'POST', { action: 'resume', root: marker.root, archive: marker.archive }), { status: 409 });
  const verify = await inspectBackup(api, profile, archive);
  await assert.rejects(verify.resume(profile.name), /No matching/);
  await assert.rejects(verify.resume('Partial', step => {
    if (step.startsWith('Restoring')) throw new Error('Paused');
  }), /Paused/);
  await assert.rejects(api(saved.path, 'POST', saved.body), { status: 403 });
  const steps = [];
  const copy = await verify.resume('Partial', step => steps.push(step));
  assert.equal(copy.id, partial.id);
  assert.equal(steps.at(-1), 'Restoring · 2 of 2');
  assert.equal(store.exportPage(copy.id).items.length, 12);
  assert.equal(db.read('restore'), undefined);
  assert.equal((await verify.resume('Partial')).id, copy.id); // Lost final response.
  assert.equal(store.profiles(user.id).length, 3);
  const state = db.read('state');
  state.completedRestore.expires = Date.now() - 1;
  await db.commit(state, []);
  await assert.rejects(verify.resume('Partial'), /No matching/);
});

test('a failed checkpoint rolls back the restored notes and search index before retry', async t => {
  const { api, profile, store, user } = await fixture(t);
  const first = store.createMemory(profile.id, input('Initial'), 'user', 'Owner', Date.now());
  store.editMemory(profile.id, first.id, { ...input('Updated'), version: 1 }, Date.now(), 'Editor');
  const archive = await createBackup(api, profile);
  const [manifest, page] = (await archive.text()).trimEnd().split('\n').map(JSON.parse);
  const next = digest('end');
  const root = digest(manifest.pages[0] + next);
  const { token, profile: target } = await backupRoute(store, user, profile, {
    action: 'begin', name: 'Retry', archive: manifest.sha256, root, retentionDays: 0,
  });
  store.db.exec(`CREATE TEMP TRIGGER fail_restore BEFORE INSERT ON library WHEN new.key = 'restore'
    BEGIN SELECT RAISE(ABORT, 'Interrupted write'); END`);
  await assert.rejects(backupRoute(store, user, target, { action: 'restore', page, next, token }), /Interrupted write/);
  store.db.exec('DROP TRIGGER fail_restore');
  const search = () => store.listMemories(target.id, { query: 'Updated', offset: 0, limit: 5 }).items;
  assert.deepEqual(search(), []);
  assert.equal(records(store, target.id).read('restore').expected, root);
  await (await inspectBackup(api, profile, archive)).resume('Retry');
  const found = search();
  assert.equal(found.length, 1);
  assert.deepEqual(store.history(target.id, found[0].id), store.history(profile.id, first.id));
});

test('resuming a download rechecks the live source after cached pages', async t => {
  const { api, profile, store } = await fixture(t);
  const checkpoint = new Map();
  const row = store.createMemory(profile.id, input('Before'), 'user', 'Owner', Date.now());
  await assert.rejects(createBackup(api, profile, step => {
    if (step.startsWith('Verifying')) throw new Error('Disconnected');
  }, { checkpoint }), /Disconnected/);
  assert.ok(checkpoint.size);
  store.editMemory(profile.id, row.id, { ...input('After'), version: 1 }, Date.now(), 'Owner');
  await assert.rejects(createBackup(api, profile, undefined, { checkpoint }), /profile changed/i);
});

test('multi-part files round trip over bounded HTTP requests and leave no staged bytes', async t => {
  const { api, profile, store } = await fixture(t);
  const files = library(store, profile.id);
  const bytes = Buffer.alloc(16 * 1024 * 1024, 0xb5);
  bytes[chunkBytes] = 123;
  const upload = await files.beginUpload({ name: 'output.bin', size: bytes.length, sha256: digest(bytes) });
  for (let index = 0; index < upload.parts; index++) {
    await files.uploadChunk(upload.uploadId, { index, data: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64') });
  }
  await files.finishUpload(upload.uploadId);
  const archive = await createBackup(api, profile);
  const chunks = [];
  let interrupted = false;
  const flaky = async (path, method, data) => {
    const result = await api(path, method, data);
    if (path.includes('/file-uploads/')) {
      chunks.push(data.index);
      if (!interrupted) {
        interrupted = true;
        throw new Error('Offline');
      }
    }
    return result;
  };
  const preview = await inspectBackup(flaky, profile, archive);
  await assert.rejects(preview.restore('Multipart'), /Offline/);
  const target = await preview.resume('Multipart');
  assert.deepEqual(chunks, Array.from({ length: upload.parts }, (_, index) => index));
  const copy = library(store, target.id);
  const { files: [file], usedBytes } = await copy.files();
  assert.equal(usedBytes, bytes.length);
  assert.equal(digest(Buffer.from((await copy.download(file.id)).data, 'base64')), digest(bytes));
  for (const prefix of ['part#', 'upload#']) assert.deepEqual(await records(store, target.id).list(prefix), []);
});

test('empty profiles restore, expired files fail validation, and deleted references stay unavailable', async t => {
  const { api, profile, store, user } = await fixture(t);
  const empty = await inspectBackup(api, profile, await createBackup(api, profile));
  const target = await empty.restore('Empty copy');
  assert.deepEqual(store.exportPage(target.id).items, []);
  const files = library(store, profile.id);
  const { file } = await files.saveFile({ name: 'retired.txt', data: base64('Retired file') });
  await files.saveConversation({ title: 'Retired', messages: [{
    role: 'user', text: 'Read this', files: [{ id: file.id, role: 'referenced', version: 1 }],
  }] });
  const raw = await (await createBackup(api, profile)).text();
  const [manifest, revision, conversation] = raw.trimEnd().split('\n').map(JSON.parse);
  const { data, ...page } = revision;
  page.file.expiresAt = Date.now() - 100;
  manifest.pages[0] = digest(JSON.stringify(page));
  delete manifest.sha256;
  manifest.sha256 = digest(JSON.stringify(manifest));
  const expired = new Blob([[manifest, { ...page, data }, conversation].map(row => JSON.stringify(row) + '\n').join('')]);
  await assert.rejects(inspectBackup(api, profile, expired), /expired/);
  assert.equal(store.profiles(user.id).length, 3);
  await files.removeFile(file.id);
  const preview = await inspectBackup(api, profile, await createBackup(api, profile));
  const copy = await preview.restore('Thread only');
  const restored = library(store, copy.id);
  const { conversations: [thread] } = await restored.conversations();
  const ref = thread.messages[0].files[0];
  assert.notEqual(ref.id, file.id);
  await assert.rejects(restored.download(ref.id, ref.version), { status: 404 });
});

// Run this round trip against the same disposable loopback Moto service as files-cloud.test.js.
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('portable archive travels SQLite → DynamoDB + S3 → SQLite', { skip: !endpoint, timeout: 30000 }, async t => {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
  const { S3Client, CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand,
    ListObjectVersionsCommand, PutBucketVersioningCommand } = await import('@aws-sdk/client-s3');
  const { DynamoStore } = await import('../src/dynamo-store.js');
  const { CloudSkills } = await import('../src/skills.js');
  const config = { endpoint, maxAttempts: 1, region: 'us-east-1',
    credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } };
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(config));
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  const Bucket = 'backup-test-' + randomUUID();
  await client.send(new CreateTableCommand({ TableName: Bucket, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
  t.after(async () => {
    await client.send(new DeleteTableCommand({ TableName: Bucket }));
    client.destroy();
  });
  await s3.send(new CreateBucketCommand({ Bucket }));
  t.after(async () => {
    const versions = await s3.send(new ListObjectVersionsCommand({ Bucket }));
    const Objects = (versions.Versions ?? []).map(({ Key, VersionId }) => ({ Key, VersionId }));
    if (Objects.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
    await s3.send(new DeleteBucketCommand({ Bucket }));
    s3.destroy();
  });
  await s3.send(new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  const cloudUser = { id: randomUUID(), email: 'hosted@example.test' };
  function createStore() {
    const store = new DynamoStore(client, Bucket, cloudUser.id, async () => [1, 0]);
    store.fileStorage = { client: s3, bucket: Bucket };
    store.skills = new CloudSkills(s3, Bucket);
    return store;
  }
  const cloud = createStore();
  await cloud.ensureProfiles();
  const [destination] = await cloud.profiles(cloudUser.id);
  const hosted = { user: () => cloudUser, store: createStore };
  const server = createApp(null, { hosted }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = '127.0.0.1:' + server.address().port;
  hosted.origin = 'https://' + host;
  const remote = async (path, method, data) => {
    if (method === 'DELETE' && /\/memories\/[a-f0-9-]+$/u.test(path)) {
      const { memory } = await remote(path);
      data = { version: memory.version, createdAt: memory.createdAt, graphVersion: memory.graphVersion ?? 0, permanent: true };
    }
    const response = await fetch('http://' + host + '/api' + path, { method, body: JSON.stringify(data),
      headers: { Origin: hosted.origin, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' } });
    const body = response.status === 204 ? null : await response.json();
    assert.ok(response.ok, path + ' ' + body?.error);
    return body;
  };
  const { api, profile, user, store } = await fixture(t);
  const memory = store.createMemory(profile.id, input('One'), 'agent', 'Editor', Date.now());
  store.editMemory(profile.id, memory.id, { ...input('Two'), version: 1 }, Date.now(), 'Owner');
  const second = store.createMemory(profile.id, input('Three'), 'user', 'Owner', Date.now());
  await changeGraph(store, profile.id, memory.id, { action: 'link', type: 'contradicts', from: memory.id, to: second.id });
  const files = library(store, profile.id);
  const { file } = await files.saveFile({ name: 'image.png', data: base64('synthetic image'), memoryIds: [memory.id] });
  await files.reindex(file.id, { version: 1, ocrPages: ['Example OCR', 'Another page'] });
  await files.saveConversation({ title: 'OCR', messages: [
    { role: 'assistant', text: 'Scanned', files: [{ id: file.id, version: 1, role: 'generated' }] },
  ] });
  await store.skills.publish(user.id, profile.id, { name: 'demo', files: [
    { path: 'SKILL.md', data: base64('---\nname: demo\ndescription: Example\n---\n') },
  ] });
  const lost = async (path, method, data) => {
    const result = await remote(path, method, data);
    if (data?.action === 'restore' && data.page.type === 'links') throw new Error('Connection lost after links');
    return result;
  };
  const source = await createBackup(api, profile);
  const upload = await inspectBackup(lost, destination, source);
  await assert.rejects(upload.restore('Cloud copy'), /Connection lost after links/);
  const imported = await (await inspectBackup(remote, destination, source)).resume('Cloud copy');
  const cloudRows = await cloud.readPrefix('MEMORY#' + imported.id + '#');
  assert.equal(cloudRows.length, 2);
  assert.ok(cloudRows.every(m => m.status === 'conflicting' && m.links.length === 1 && m.embedding.length === 2));
  const archive = await createBackup(remote, imported);
  assert.doesNotMatch(await archive.text(), /artifacts\/|VersionId|memoryScope|embedding|USER#/);
  const download = await inspectBackup(api, profile, archive);
  assert.deepEqual(download.counts, upload.counts);
  const copy = await download.restore('Local copy');
  const returned = store.exportPage(copy.id).items.find(m => m.title === 'Two');
  assert.deepEqual(store.history(copy.id, returned.id), store.history(profile.id, memory.id));
  const restored = library(store, copy.id);
  const { files: [image] } = await restored.files('example');
  assert.deepEqual(image.memoryIds, [returned.id]);
  assert.equal((await restored.download(image.id)).text, 'Example OCR\n\nAnother page');
  const { conversations: [conversation] } = await restored.conversations();
  assert.equal(conversation.messages[0].files[0].id, image.id);
  assert.deepEqual(await store.skills.list(user.id, copy.id), await store.skills.list(user.id, profile.id));
  const cleanup = [];
  const personal = (await cloud.profiles(cloudUser.id)).find(p => p.name === 'Personal');
  try {
    await checkBackup({ api: remote, profile: personal, cleanup });
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
});
