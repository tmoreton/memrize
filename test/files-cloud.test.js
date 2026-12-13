import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectVersionsCommand,
  PutBucketVersioningCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoStore } from '../src/dynamo-store.js';
import { fileAccess, library } from '../src/files.js';

// Run against a disposable local Moto server supporting both DynamoDB and S3.
// MEMRIZE_FILES_EMULATOR=http://127.0.0.1:5000 node --test test/files-cloud.test.js
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('hosted files keep one concurrent winner, enforce access and erase exact S3 versions',
  { skip: !endpoint, timeout: 30_000 }, async t => {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
    const config = { region: 'us-east-1', endpoint, maxAttempts: 1,
      credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } };
    const db = DynamoDBDocumentClient.from(new DynamoDBClient(config));
    const s3 = new S3Client({ ...config, forcePathStyle: true });
    const bucket = 'memrize-local-' + randomUUID();
    const table = bucket;
    const versions = () => s3.send(new ListObjectVersionsCommand({ Bucket: bucket }));
    await db.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
    t.after(async () => {
      await db.send(new DeleteTableCommand({ TableName: table }));
      db.destroy();
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    t.after(async () => {
      const objects = await versions();
      const left = [...objects.Versions ?? [], ...objects.DeleteMarkers ?? []];
      if (left.length) await s3.send(new DeleteObjectsCommand({ Bucket: bucket,
        Delete: { Objects: left.map(({ Key, VersionId }) => ({ Key, VersionId })) } }));
      await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
      s3.destroy();
    });
    await s3.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
    const makeStore = user => {
      const store = new DynamoStore(db, table, user, async text => /budget|finance/iu.test(text) ? [1, 0] : [0, 1]);
      store.fileStorage = { client: s3, bucket };
      return store;
    };
    const store = makeStore('owner');
    await store.ensureProfiles();
    const [{ id: profile }, { id: other }] = await store.profiles(store.userId);
    const owner = library(store, profile);
    const grant = await store.createRemoteConnection({ profileId: profile, label: 'Agent', permission: 'edit',
      authentication: 'token' }, 'fake', Date.now(), Date.now() + 60_000);
    assert.equal(await fileAccess(store, grant), false);
    await owner.settings(store.userId, { id: grant.id, enabled: true });
    assert.ok(await fileAccess(store, grant));
    const agent = library(store, profile, grant.label, grant);
    const input = text => ({ name: 'report.txt', data: Buffer.from(text).toString('base64') });
    const initial = input('Original draft.');
    const { file: { id } } = await agent.saveFile(initial);
    for (const isolated of [library(store, other), library(makeStore('stranger'), profile)]) {
      assert.deepEqual((await isolated.files('report')).files, []);
      await assert.rejects(isolated.download(id), { status: 404 });
    }
    const memory = await store.createMemory(profile, { title: 'Trip', kind: 'Fact', body: 'Travel in May.' },
      'user', 'Demo', Date.now());
    const { conversation } = await agent.saveConversation({ title: 'Trip notes',
      messages: [{ text: 'Approved.', role: 'user', memoryIds: [memory.id], files: [{ id, version: 1, role: 'referenced' }] }] });

    // Race two updates after each has read version 1. Deterministically commit
    // the second one while the first is between its S3 put and DynamoDB write.
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const delayed = makeStore(store.userId);
    delayed.fileStorage.client = { async send(command) {
      const result = await s3.send(command);
      if (command instanceof PutObjectCommand) {
        ready.resolve();
        await release.promise;
      }
      return result;
    } };
    const stale = library(delayed, profile, grant.label, grant).saveFile({ id, version: 1, ...input('Losing draft.') });
    const updated = input('New budget details.');
    try {
      await Promise.race([ready.promise, stale]);
      await owner.saveFile({ id, version: 1, ...updated, memoryIds: [memory.id] });
    } finally {
      release.resolve();
    }
    await assert.rejects(stale, { status: 409 });
    assert.equal((await owner.download(id, 1)).data, initial.data);
    assert.equal((await agent.download(id)).data, updated.data);
    const history = await owner.history(id);
    assert.deepEqual(history.versions.map(v => v.version), [2, 1]);
    assert.deepEqual(history.conversations.map(c => c.id), [conversation.id]);
    assert.equal((await owner.files()).usedBytes, Buffer.from(initial.data, 'base64').length + Buffer.from(updated.data, 'base64').length);
    const hit = (await owner.files('finance')).files[0];
    assert.equal(hit.version, 2);
    assert.equal(hit.location, 'Line 1');
    assert.ok(!('chunks' in hit) && !('object' in hit));
    assert.equal((await owner.files('Original')).files.length, 0);
    assert.equal((await versions()).Versions.length, 2);

    await owner.settings(store.userId, { id: grant.id, enabled: false });
    assert.equal(await fileAccess(store, grant), false);
    await assert.rejects(agent.saveFile(input('Disabled')), { status: 403 });
    await owner.settings(store.userId, { id: grant.id, enabled: true });
    await store.revokeRemoteConnection(grant.id, Date.now());
    await assert.rejects(agent.saveFile(input('Revoked')), error => [403, 409].includes(error.status));
    assert.equal((await versions()).Versions.length, 2);

    // Emulate a failed S3 cleanup. The pending receipt must survive removal
    // of the metadata, and the next listing should reclaim both versions.
    const broken = makeStore(store.userId);
    broken.fileStorage.client = { send: async command => command instanceof DeleteObjectsCommand
      ? { Errors: [{ Code: 'InternalError' }] } : s3.send(command) };
    await assert.rejects(library(broken, profile).removeFile(id), { status: 503 });
    await assert.rejects(owner.download(id, 1), { status: 404 });
    assert.equal((await versions()).Versions.length, 2);
    const empty = await owner.files();
    assert.equal(empty.usedBytes, 0);
    assert.deepEqual(empty.files, []);
    const erased = await versions();
    assert.equal(erased.Versions?.length ?? 0, 0);
    assert.equal(erased.DeleteMarkers?.length ?? 0, 0);
    assert.equal((await owner.conversation(conversation.id)).conversation.messages[0].files[0].id, id);
    assert.equal((await store.memory(profile, memory.id)).id, memory.id);

    // Temporary parts are private, versioned objects. Once committed, one
    // immutable object remains. MCP pages fetch one verified block rather
    // than the entire 16 MiB original, with no S3 listing permissions.
    const bytes = Buffer.alloc(16 * 1024 * 1024, 0x61);
    const { uploadId, parts, chunkBytes } = await owner.beginUpload({ name: 'large.txt', size: bytes.length });
    for (let index = 0; index < parts; index++) {
      await owner.uploadChunk(uploadId, { index,
        data: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64') });
    }
    assert.equal((await versions()).Versions.length, parts);
    assert.deepEqual((await owner.files()).files, []);
    const { file: large } = await owner.finishUpload(uploadId);
    assert.equal((await versions()).Versions.length, 1);
    const limited = makeStore(store.userId);
    const ranges = [];
    limited.fileStorage.client = { send(command) {
      if (command instanceof GetObjectCommand) ranges.push(command.input.Range);
      return s3.send(command);
    } };
    const pages = library(limited, profile);
    const read = { id: large.id, offset: 210000, limit: 24 };
    assert.equal((await pages.filePage(read)).text, 'a'.repeat(24));
    assert.equal((await pages.filePage({ ...read, format: 'base64' })).data, 'YWFh'.repeat(6));
    assert.deepEqual(ranges, ['bytes=196608-294911', 'bytes=98304-196607']);
    const part = await pages.downloadPart(large.id, 1, 1);
    assert.ok(part.data === bytes.subarray(chunkBytes, chunkBytes * 2).toString('base64'));
    await owner.removeFile(large.id);
    assert.equal((await versions()).Versions?.length ?? 0, 0);
  });
