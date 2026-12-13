import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoStore } from '../src/dynamo-store.js';
import { library } from '../src/files.js';
import { records } from '../src/file-storage.js';
import { Store } from '../src/store.js';

const profileLimit = 100 * 1024 * 1024;
const limitBytes = 5 * profileLimit;
const fileInput = text => ({ name: 'data.txt', data: Buffer.from(text).toString('base64') });
const pending = { name: 'draft.txt', size: 2 };

test('only owners see aggregate storage, and SQLite has no aggregate cap', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('files@example.test', 'invite', now, now + 60_000);
  const user = store.acceptInvite('invite', 'unused', 'token', now, now + 60_000);
  const [work, personal] = store.profiles(user.id);
  const api = library(store, work.id), other = library(store, personal.id);
  const totals = async () => (await api.settings(user.id)).accountStorage;
  const { file } = await api.saveFile(fileInput('one'));
  await api.saveFile({ id: file.id, version: 1, ...fileInput('two') });
  await other.saveFile(fileInput('three'));
  const { uploadId } = await other.beginUpload(pending);
  await other.uploadChunk(uploadId, { index: 0, data: fileInput('ok').data });
  assert.deepEqual(await totals(), { usedBytes: 11, reservedBytes: 2, limitBytes: null });
  assert.equal((await api.files()).accountStorage, undefined);
  await assert.rejects(api.settings('stranger'), { status: 403 });
  await assert.rejects(library(store, work.id, 'Agent', { profileId: work.id }).settings(user.id), { status: 403 });
  await assert.rejects(api.settings(user.id, { limitBytes: 1000 }), { status: 400 });
  await other.cancelUpload(uploadId);
  await api.removeFile(file.id);
  assert.deepEqual(await totals(), { usedBytes: 5, reservedBytes: 0, limitBytes: null });

  // Even without an account limit, direct writes must leave room for staged
  // parts in the same profile. Simulate a large existing file with a counter.
  const db = records(store, work.id);
  await db.commit({ ...db.read('state'), usedBytes: profileLimit - 3 }, []);
  const upload = await api.beginUpload(pending);
  await assert.rejects(api.saveFile(fileInput('xx')), { status: 409, message: /100 MiB/ });
  await api.saveFile(fileInput('x'));
  await api.uploadChunk(upload.uploadId, { index: 0, data: fileInput('ok').data });
  await api.finishUpload(upload.uploadId);
  assert.equal((await api.files()).usedBytes, profileLimit);
});

test('a full hosted account rejects new files and reservations before indexing or uploading', async () => {
  const store = { userId: 'owner', fileStorage: {}, readPrefix: async () => [],
    read: async key => key === 'QUOTA#FILES' ? { allocatedBytes: limitBytes, reservedBytes: 0 } : null,
    profiles: () => assert.fail('Should not rescan the account'), embed: () => assert.fail('Should not index') };
  const owner = library(store, randomUUID());
  await assert.rejects(owner.saveFile(fileInput('a')), { status: 409, message: /account/i });
  await assert.rejects(owner.beginUpload(pending), { status: 409, message: /account/i });
  await assert.rejects(owner.settings('stranger'), { status: 403 });
});

test('a DynamoDB transaction conflict leaves the account reservation uncommitted and retryable', async () => {
  const store = new DynamoStore({}, 'test', 'owner');
  store.fileStorage = {};
  store.read = async key => key === 'QUOTA#FILES' ? { allocatedBytes: 0, reservedBytes: 0 } : null;
  store.readPrefix = async () => [];
  store.transact = async operations => {
    assert.equal(operations.at(-1).Update.Key.sk, 'QUOTA#FILES');
    throw Object.assign(new Error(), { name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'TransactionConflict' }] });
  };
  await assert.rejects(library(store, randomUUID()).beginUpload(pending), { status: 409 });
});

// Exercise the conditional writes against the same loopback DynamoDB emulator
// as files-cloud.test.js. Control the object store to force a cross-profile race.
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('hosted accounts include existing files and reservations and enforce the cap across simultaneous writes',
  { skip: !endpoint, timeout: 30_000 }, async t => {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
    const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1', endpoint, maxAttempts: 1,
      credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } }));
    const table = 'quota-' + randomUUID();
    await db.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
    t.after(async () => {
      await db.send(new DeleteTableCommand({ TableName: table }));
      db.destroy();
    });
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const objects = new Map();
    const client = { async send(command) {
      const { Key, Body } = command.input;
      if (command instanceof PutObjectCommand) {
        objects.set(Key, Body);
        if (Body.toString() === 'late') {
          ready.resolve();
          await release.promise;
        }
        return { VersionId: randomUUID() };
      }
      if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: () => objects.get(Key) } };
      assert.ok(command instanceof DeleteObjectsCommand);
      for (const { Key } of command.input.Delete.Objects) objects.delete(Key);
      return {};
    } };
    const store = new DynamoStore(db, table, 'owner', async () => [1, 0]);
    store.fileStorage = { client, bucket: 'test' };
    const profile = async name => (await store.createProfile(store.userId, name, Date.now())).id;
    const first = library(store, await profile('First')), second = library(store, await profile('Second'));
    const totals = async () => (await second.settings(store.userId)).accountStorage;
    const { file: legacy } = await first.saveFile(fileInput('original'));
    const old = await first.beginUpload(pending);
    // Simulate upgrading an account with legacy counters and an unfinished upload.
    for (let n = 0; n < 5; n++) {
      const id = await profile('Legacy ' + n);
      await store.transact([store.put('LIBRARY#' + id + '#state',
        { generation: randomUUID(), fileCount: 8, usedBytes: profileLimit - (n === 0 ? 6 : 0) })]);
    }
    await db.send(new DeleteCommand({ TableName: table, Key: store.key('QUOTA#FILES') }));
    assert.deepEqual(await totals(), { usedBytes: limitBytes + 2, reservedBytes: 2, limitBytes });
    assert.equal((await first.files()).files[0].id, legacy.id);
    await assert.rejects(second.saveFile(fileInput('x')), { status: 409 });
    await first.cancelUpload(old.uploadId);
    await assert.rejects(second.beginUpload(pending), { status: 409 });
    await first.removeFile(legacy.id);
    assert.deepEqual(await totals(), { usedBytes: limitBytes - 6, reservedBytes: 0, limitBytes });

    // Both requests pass preflight with six bytes available. Only one four-byte write fits.
    const late = first.saveFile(fileInput('late'));
    let winner;
    try {
      await Promise.race([late, ready.promise]);
      winner = (await second.saveFile(fileInput('kept'))).file;
    } finally {
      release.resolve();
    }
    await assert.rejects(late, { status: 409 });
    assert.equal(objects.size, 1);
    const upload = await second.beginUpload({ ...pending, id: winner.id, version: 1 });
    assert.deepEqual(await totals(), { usedBytes: limitBytes - 2, reservedBytes: 2, limitBytes });
    await assert.rejects(first.saveFile(fileInput('x')), { status: 409 });
    await second.uploadChunk(upload.uploadId, { index: 0, data: fileInput('ok').data });
    await second.finishUpload(upload.uploadId);
    assert.deepEqual(await totals(), { usedBytes: limitBytes, reservedBytes: 0, limitBytes });
    await second.removeFile(winner.id);
    assert.equal(objects.size, 0);

    const expired = await first.beginUpload(pending);
    const clock = t.mock.method(Date, 'now', () => expired.expiresAt + 1);
    await first.files();
    clock.mock.restore();
    assert.deepEqual(await totals(), { usedBytes: limitBytes - 6, reservedBytes: 0, limitBytes });
  });
