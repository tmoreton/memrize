import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, ListObjectVersionsCommand,
  PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { manageProfile } from '../src/profiles.js';
import { removeMemory, changeTrash, listTrash, pruneTrash } from '../src/trash.js';
import { changeGraph } from '../src/memory-graph.js';
import { library } from '../src/files.js';
import { accountStorage } from '../src/file-storage.js';
import { importMarkdownNote } from '../src/markdown-import.js';
import { stableId } from '../src/workspace-records.js';

const note = { kind: 'Fact', title: 'Editor', body: 'Prefer dark mode.' };
const stamp = ({ version, createdAt, graphVersion = 0 }) => ({ version, createdAt, graphVersion });

async function exercise(store, user) {
  const [profile, other] = await store.profiles(user);
  const { id } = profile;
  const list = async () => (await store.profiles(user, true)).find(p => p.id === id);
  const manage = input => manageProfile(store, user, id, input);
  const current = memory => store.memory(id, memory.id, true);
  await assert.rejects(manageProfile(store, randomUUID(), id, { action: 'archive', name: profile.name }), { status: 404 });
  await assert.rejects(manage({ action: 'rename', previous: profile.name, name: other.name }), { status: 409 });
  await manage({ action: 'rename', previous: profile.name, name: 'Research' });
  assert.equal((await list()).name, 'Research');
  await assert.rejects(manage({ action: 'archive', name: profile.name }), { status: 409 });

  const now = Date.now();
  const a = await store.createMemory(id, note, 'user', 'Owner', now);
  const b = await store.createMemory(id, { ...note, body: 'Prefer light mode.' }, 'user', 'Owner', now + 1);
  const saved = await store.editMemory(id, a.id, { ...note, body: 'Prefer system theme.', version: 1 }, now + 2, 'Owner');
  await assert.rejects(removeMemory(store, id, a.id, stamp(a)), { status: 409 });
  const edge = { action: 'link', type: 'supersedes', from: a.id, to: b.id };
  assert.ok((await changeGraph(store, id, a.id, edge)).ok);
  await assert.rejects(removeMemory(store, id, a.id, stamp(saved)), { status: 409 });
  const linked = await current(a);
  await changeTrash(store, id, { action: 'retention', days: 7 });
  const removed = await removeMemory(store, id, a.id, stamp(linked));
  assert.ok(!await current(a));
  assert.equal((await current(b)).links, undefined);
  assert.equal((await listTrash(store, other.id)).items.length, 0);
  await pruneTrash(store, id);
  const trash = await listTrash(store, id);
  assert.equal(trash.days, 7);
  assert.equal(trash.items.length, 1);
  assert.equal(trash.items[0].expiresAt - trash.items[0].deletedAt, 7 * 86400000);
  assert.equal(trash.items[0].body, undefined);
  const restore = { action: 'restore', id: removed.id };
  await assert.rejects(changeTrash(store, other.id, restore), { status: 404 });
  assert.equal((await changeTrash(store, id, restore)).skipped, 0);
  assert.deepEqual((await current(a)).links, linked.links);
  assert.equal((await current(b)).status, 'superseded');
  assert.deepEqual((await store.history(id, a.id)).map(v => v.body), [saved.body, a.body]);
  await assert.rejects(changeTrash(store, id, restore), { status: 404 });
  await assert.rejects(removeMemory(store, id, a.id, stamp(linked)), { status: 409 });
  const second = await removeMemory(store, id, a.id, stamp(await current(a)));
  await store.editMemory(id, b.id, { ...note, version: 1 }, now + 10, 'Owner');
  assert.equal((await changeTrash(store, id, { action: 'restore', id: second.id })).skipped, 1);
  assert.equal((await current(b)).links, undefined);
  const third = await removeMemory(store, id, a.id, stamp(await current(a)));
  await changeTrash(store, id, { action: 'purge', id: third.id });
  assert.equal((await listTrash(store, id)).items.length, 0);

  const files = library(store, id);
  const md = { source: 'mac', path: 'plans/weekly.md', body: '# Weekly plan\nBoard games' };
  const read = (body, profile = id) => importMarkdownNote(store, profile, { ...md, body }, 'Owner', now);
  assert.equal(await read(md.body), 'added');
  assert.equal(await read(md.body), 'unchanged');
  assert.equal(await read('Revised weekly plan'), 'updated');
  const imported = stableId(['markdown-note', id, md.source, md.path]);
  assert.equal((await store.history(id, imported))[1].body, md.body);
  assert.ok(!await store.memory(other.id, imported));
  assert.equal(await store.deleteMemory(id, imported), true);
  assert.equal(await read('Restore weekly plan'), 'preserved');
  const legacy = stableId(['stash-note', id, md.source, 'previous.md']);
  if (!store.db) {
    const cursor = store.put('STASH_IMPORT#' + id + '#' + legacy, { digest: 'older', version: 1 });
    assert.ok(await store.transact([cursor]));
    assert.equal(await importMarkdownNote(store, id, { ...md, path: 'previous.md' }, 'Owner', now), 'preserved');
  }
  await files.saveFile({ name: 'example.txt', data: Buffer.from('hello').toString('base64') });
  await files.beginUpload({ name: 'pending.txt', size: 3 });
  const params = { label: 'Assistant', permission: 'read' };
  const grant = store.db ? store.createGrant(id, params, 'hash', now, now + 60000)
    : await store.createRemoteConnection({ ...params, profileId: id, authentication: 'token' }, 'hash', now, now + 60000);
  const authorized = () => store.db ? store.grant('hash', Date.now()) : store.remoteConnection(grant.id);
  const archive = { action: 'archive', name: 'Research' };
  await manage(archive);
  assert.ok(!await authorized());
  assert.ok(!await store.profile(user, id));
  assert.equal((await store.profiles(user)).length, 1);
  await assert.rejects(manageProfile(store, user, other.id, { action: 'archive', name: other.name }), { status: 409 });
  await manage({ action: 'restore', name: archive.name, archivedAt: (await list()).archivedAt });
  assert.equal((await authorized()).id, grant.id);
  assert.equal((await current(b)).id, b.id);
  await manage(archive);
  if (!store.db) {
    const put = store.put('LIBRARY#' + id + '#late-write', { id: 'late-write' });
    assert.equal(await store.transact([put]), false);
  }
  const archivedAt = (await list()).archivedAt;
  const deletion = { action: 'delete', name: archive.name, archivedAt };
  await assert.rejects(manage({ ...deletion, archivedAt: archivedAt - 1 }), { status: 409 });
  let passes = 0;
  while (!(await manage(deletion)).done) assert.ok(++passes < 10);
  assert.ok(!await list());
  assert.ok(!await current(b));
  assert.ok(!await store.markdownCursor(id, imported, legacy));
  assert.ok(!(await authorized())?.profileId);
  if (store.db) {
    const replay = [{ ...params, id: grant.id, hash: 'hash' }];
    assert.equal(store.createProjectGrants(other.id, replay, now, now + 60000), false);
  }
  const quota = await accountStorage(store, user);
  assert.equal(quota.usedBytes + quota.reservedBytes, 0);
  await store.ensureProfiles?.();
  assert.equal((await store.profiles(user)).length, 1);
  assert.ok(await store.createProfile(user, archive.name, Date.now()));
}

test('SQLite trash and profile lifecycle preserve revisions, isolation, links and permissions', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('owner@example.test', 'invite', now, now + 60000);
  const user = store.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  await exercise(store, user.id);
});

test('expired trash cannot be recovered, even before cleanup', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('owner@example.test', 'invite', now, now + 60000);
  const user = store.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [profile] = store.profiles(user.id);
  const memory = store.createMemory(profile.id, note, 'user', 'Owner', now);
  const { id } = await removeMemory(store, profile.id, memory.id, stamp(memory));
  t.mock.timers.enable({ apis: ['Date'], now: now + 31 * 86400000 });
  await assert.rejects(changeTrash(store, profile.id, { action: 'restore', id }), { status: 404 });
  assert.deepEqual((await listTrash(store, profile.id)).items, []);
});

const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('DynamoDB profile lifecycle with trash, agent access, quota and versioned S3 cleanup', { skip: !endpoint }, async t => {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
  const config = { endpoint, region: 'us-east-1', maxAttempts: 1, credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } };
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(config));
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  const table = 'memrize-test-' + randomUUID();
  await client.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
  t.after(async () => { await client.send(new DeleteTableCommand({ TableName: table })); client.destroy(); });
  await s3.send(new CreateBucketCommand({ Bucket: table }));
  const versions = async () => (await s3.send(new ListObjectVersionsCommand({ Bucket: table }))).Versions ?? [];
  t.after(async () => {
    const objects = await versions();
    if (objects.length) await s3.send(new DeleteObjectsCommand({ Bucket: table,
      Delete: { Objects: objects.map(({ Key, VersionId }) => ({ Key, VersionId })) } }));
    await s3.send(new DeleteBucketCommand({ Bucket: table }));
    s3.destroy();
  });
  await s3.send(new PutBucketVersioningCommand({ Bucket: table, VersioningConfiguration: { Status: 'Enabled' } }));
  const store = new DynamoStore(client, table, randomUUID(), async () => [0, 1]);
  store.fileStorage = { client: s3, bucket: table };
  await store.ensureProfiles();
  await exercise(store, store.userId);
  assert.equal((await versions()).length, 0);
});
