import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, ListObjectVersionsCommand,
  PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoStore } from '../src/dynamo-store.js';
import { library } from '../src/files.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { Store } from '../src/store.js';
import { recordActivity, teamRequest } from '../src/teams.js';
import { snapshotKey, teamRecords, workspaceKey } from '../src/team-storage.js';

function local(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return ['owner', 'peer', 'other'].map((name, i) => {
    const session = token(), email = name + '@example.test', now = Date.now();
    store[i ? 'invite' : 'initialInvite'](email, name, now, now + 60_000);
    const user = store.acceptInvite(name, 'unused', digest(session), now, now + 60_000);
    return { user, store, session };
  });
}

const as = ({ store, user }) => (method, path = '', data) => teamRequest(store, user, method, path ? path.split('/') : [], data);
const create = { name: 'Design review', alias: 'Sam' };
const note = { title: 'Scope', kind: 'Decision', body: 'Start with the desktop.' };
const allow = (peer, role = 'viewer') => ({ email: peer.user.email, role });

async function exercise([owner, peer, stranger]) {
  const a = as(owner), b = as(peer), c = as(stranger);
  const { team: { id } } = await a('POST', '', create);
  const db = teamRecords(owner.store);
  assert.equal((await a('GET')).teams[0].role, 'owner');
  assert.deepEqual(await b('GET'), { teams: [] });
  await assert.rejects(b('GET', id), { status: 404 });
  await assert.rejects(b('POST', id + '/notes', note), { status: 404 });
  await assert.rejects(a('POST', id + '/invites', allow(peer, 'owner')), { status: 400 });
  const first = await a('POST', id + '/invites', allow(peer));
  assert.ok(!JSON.stringify((await db.read(workspaceKey(id))).value).includes(first.code));
  const { code } = await a('POST', id + '/invites', allow(peer));
  await assert.rejects(b('POST', 'join', { alias: 'Pat', code: first.code }), { status: 403 });
  await assert.rejects(c('POST', 'join', { alias: 'Pat', code }), { status: 403 });
  await assert.rejects(b('POST', 'join', { alias: 'Sam', code }), { status: 409 });
  const join = { alias: 'Pat', code };
  const { team } = await b('POST', 'join', join);
  assert.equal(team.role, 'viewer');
  assert.equal(team.invites, undefined);
  const visible = JSON.stringify(team);
  for (const secret of [code, owner.user.id, owner.user.email, peer.user.id, peer.user.email, digest(code)]) {
    assert.ok(!visible.includes(secret));
  }
  await assert.rejects(b('POST', 'join', join), { status: 403 });
  await assert.rejects(b('POST', id + '/notes', note), { status: 403 });
  const member = id + '/members/' + team.memberId;
  await assert.rejects(b('PATCH', member, { role: 'editor' }), { status: 403 });
  await assert.rejects(a('DELETE', id + '/members/' + team.members[0].id), { status: 403 });
  await a('PATCH', member, { role: 'editor' });
  assert.equal((await b('GET')).teams[0].role, 'editor');
  await assert.rejects(b('POST', id + '/invites', allow(stranger)), { status: 403 });
  await assert.rejects(b('DELETE', id), { status: 403 });
  const { team: { notes: [entry] } } = await b('POST', id + '/notes', note);
  const path = id + '/notes/' + entry.id;
  assert.equal((await a('GET', id)).team.notes[0].editor, 'Pat');
  await a('PATCH', path, { ...note, body: 'Start with mobile.', version: 1 });
  await assert.rejects(b('PATCH', path, { ...note, version: 1 }), { status: 409 });
  await assert.rejects(b('DELETE', path + '/1'), { status: 409 });
  assert.deepEqual((await b('DELETE', path + '/2')).team.notes, []);
  const [profile] = await owner.store.profiles(owner.user.id);
  await assert.rejects(b('POST', id + '/files', { profileId: profile.id, fileId: randomUUID(), version: 1 }), { status: 404 });
  const event = { action: 'memory.created', connectionId: randomUUID(), resourceId: randomUUID(), token: 'private', body: 'secret' };
  assert.ok(await recordActivity(owner.store, profile.id, event));
  const activity = 'activity/' + profile.id;
  const { events } = await a('GET', activity);
  assert.equal(events[0].connectionId, event.connectionId);
  assert.equal(events[0].resourceId, event.resourceId);
  assert.equal(events[0].token, undefined);
  assert.equal(events[0].body, undefined);
  await assert.rejects(b('GET', activity), { status: 404 });
  assert.ok(!JSON.stringify(await b('GET', id)).includes(event.connectionId));

  const stale = await db.read(workspaceKey(id));
  await a('DELETE', member);
  assert.equal(await db.commit([stale]), false);
  assert.deepEqual(await b('GET'), { teams: [] });
  await assert.rejects(b('GET', id), { status: 404 });
  await assert.rejects(b('POST', id + '/notes', note), { status: 404 });
  await assert.rejects(b('POST', 'join', join), { status: 403 });
  const next = await a('POST', id + '/invites', allow(peer));
  await a('DELETE', id + '/invites/' + next.team.invites[0].id);
  await assert.rejects(b('POST', 'join', { ...join, code: next.code }), { status: 403 });
  const expiring = await a('POST', id + '/invites', allow(peer));
  const outOfTime = await db.read(workspaceKey(id));
  outOfTime.value.invites[0].expiresAt = Date.now() - 1;
  assert.ok(await db.commit([outOfTime]));
  await assert.rejects(b('POST', 'join', { ...join, code: expiring.code }), { status: 403 });
  assert.equal((await a('GET', id)).team.invites.length, 0);
  const invited = await a('POST', id + '/invites', allow(stranger));
  await c('POST', 'join', { alias: 'Eli', code: invited.code });
  assert.equal((await c('GET', id)).team.events[0].action, 'member.joined');
  await a('DELETE', id);
  assert.deepEqual(await c('GET'), { teams: [] });
  await assert.rejects(a('GET', id), { status: 404 });
}

test('SQLite teams isolate personal profiles, enforce membership and serialize revocation', t => exercise(local(t)));

async function snapshots([owner, peer, stranger]) {
  const a = as(owner), b = as(peer), c = as(stranger);
  const [profile] = await owner.store.profiles(owner.user.id);
  const { team: { id } } = await a('POST', '', create);
  const invite = async () => b('POST', 'join', { alias: 'Lee', code: (await a('POST', id + '/invites', allow(peer))).code });
  const { team: { memberId } } = await invite();
  const files = library(owner.store, profile.id);
  const original = { name: 'record.txt', data: Buffer.from('Original note').toString('base64') };
  const { file } = await files.saveFile(original);
  await files.saveFile({ ...original, id: file.id, version: 1, data: Buffer.from('New private data').toString('base64') });
  const input = { profileId: profile.id, fileId: file.id, version: 1 };
  await assert.rejects(b('POST', id + '/files', input), { status: 403 });
  const oversized = await files.saveFile({ name: 'large.bin', data: Buffer.alloc(192 * 1024 + 1).toString('base64') });
  await assert.rejects(a('POST', id + '/files', { ...input, fileId: oversized.file.id }), { status: 413 });
  await files.removeFile(oversized.file.id);
  const removed = (await a('POST', id + '/files', input)).team.files[0];
  await a('DELETE', id + '/files/' + removed.id);
  await assert.rejects(b('GET', id + '/files/' + removed.id), { status: 404 });
  const shared = (await a('POST', id + '/files', input)).team.files[0];
  const path = id + '/files/' + shared.id;
  assert.equal(shared.name, file.name);
  assert.ok(!JSON.stringify(shared).includes(file.id));
  await assert.rejects(c('GET', path), { status: 404 });
  await assert.rejects(b('DELETE', path), { status: 403 });
  await files.removeFile(file.id);
  assert.equal((await b('GET', path)).data, original.data);
  await b('DELETE', id + '/members/' + memberId);
  await assert.rejects(b('GET', path), { status: 404 });
  const db = teamRecords(owner.store);
  assert.equal((await db.read(snapshotKey(id, shared.id))).value, original.data);
  await a('DELETE', id);
  assert.equal((await db.read(snapshotKey(id, shared.id))).value, undefined);
}

test('team snapshots are explicit, detached, private and removed with the workspace', t => snapshots(local(t)));

test('activity is bounded, rejects unexpected text and stays private to its profile', async t => {
  const [owner] = local(t);
  const call = as(owner);
  const [work, personal] = owner.store.profiles(owner.user.id);
  assert.equal(await recordActivity(owner.store, work.id, { action: 'Untrusted text' }), false);
  for (let i = 0; i < 105; i++) {
    assert.ok(await recordActivity(owner.store, work.id, { action: 'memory.edited', connectionId: 'private', resourceId: randomUUID() }));
  }
  const { events } = await call('GET', 'activity/' + work.id);
  assert.equal(events.length, 100);
  assert.ok(events.every(event => !event.connectionId));
  assert.deepEqual(await call('GET', 'activity/' + personal.id), { events: [] });
  assert.equal(await recordActivity({}, work.id, { action: 'memory.edited' }), false);
});

test('team HTTP routes require dashboard authentication and a matching write origin', async t => {
  const [{ store, session }] = local(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const cookie = 'memory_session=' + session;
  const request = headers => fetch(url + '/api/teams', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(create),
  });
  assert.equal((await request({ origin: url })).status, 401);
  assert.equal((await request({ cookie })).status, 403);
  assert.equal((await request({ cookie, origin: 'https://unrelated.invalid' })).status, 403);
  const response = await request({ cookie, origin: url });
  assert.ok(response.ok);
  assert.match(response.headers.get('cache-control'), /no-store/u);
  assert.equal((await response.json()).team.name, create.name);
});

test('profile activity attributes committed file and conversation writes to the agent without recording content', async t => {
  const [owner] = local(t);
  const { store, user } = owner;
  const [profile] = store.profiles(user.id);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const credential = 'mem_' + token();
  const now = Date.now();
  const grant = store.createGrant(profile.id, { label: 'QA agent', permission: 'edit' }, digest(credential), now, now + 60_000);
  await library(store, profile.id).settings(user.id, { id: grant.id, enabled: true });
  async function invoke(name, args) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + credential },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.ok(response.ok);
    return (await response.json()).result;
  }
  const file = (await invoke('save_file', { name: 'secret.txt', text: 'secret text' })).structuredContent.file;
  await invoke('get_file', { id: file.id });
  assert.ok((await invoke('save_file', { name: 'secret.txt' })).isError);
  const { conversation } = (await invoke('save_conversation', { title: 'secret title',
    messages: [{ role: 'assistant', text: 'secret message' }] })).structuredContent;
  const { events } = await as(owner)('GET', 'activity/' + profile.id);
  assert.deepEqual(events.map(({ action, resourceId, connectionId }) => [action, resourceId, connectionId]),
    [['conversation.saved', conversation.id, grant.id], ['file.saved', file.id, grant.id]]);
  assert.ok(!JSON.stringify(events).includes('secret'));
  assert.ok(!JSON.stringify(events).includes(credential));
});

// Use the existing loopback-only disposable Moto server from the files suite.
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
test('DynamoDB teams enforce the same access and conditional write rules', { skip: !endpoint }, async t => {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
  const config = { region: 'us-east-1', endpoint, maxAttempts: 1,
    credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } };
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(config));
  const table = 'memrize-local-' + randomUUID();
  await client.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
  t.after(async () => {
    await client.send(new DeleteTableCommand({ TableName: table }));
    client.destroy();
  });
  const users = ['owner', 'peer', 'other'].map(name => {
    const user = { email: name + '@example.test', id: randomUUID() };
    return { user, store: new DynamoStore(client, table, user.id, async () => [1, 0]) };
  });
  await users[0].store.ensureProfiles();
  await assert.rejects(teamRequest(users[1].store, users[0].user, 'GET', []), { status: 403 });
  await exercise(users);
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  const Bucket = table;
  await s3.send(new CreateBucketCommand({ Bucket }));
  t.after(async () => {
    const { Versions = [], DeleteMarkers = [] } = await s3.send(new ListObjectVersionsCommand({ Bucket }));
    const Objects = [...Versions, ...DeleteMarkers].map(({ Key, VersionId }) => ({ Key, VersionId }));
    if (Objects.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
    await s3.send(new DeleteBucketCommand({ Bucket }));
    s3.destroy();
  });
  await s3.send(new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  users[0].store.fileStorage = { client: s3, bucket: Bucket };
  await snapshots(users);
});
