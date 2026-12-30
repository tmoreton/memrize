import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { fileAccess, library } from '../src/files.js';
import { fileNodes } from '../public/files.js';

const fileInput = text => ({ name: 'review.md', data: Buffer.from(text).toString('base64'), mime: 'text/markdown' });
async function fixture(t) {
  const store = new Store(':memory:');
  const session = token(), now = Date.now();
  store.initialInvite('files@example.test', 'invite', now, now + 100000);
  const user = store.acceptInvite('invite', 'unused', digest(session), now, now + 100000);
  const [work, personal] = store.profiles(user.id);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  async function api(route, method = 'GET', body, status = method === 'POST' ? 201 : 200, profile = work.id, headers) {
    const response = await fetch(base + '/api/profiles/' + profile + '/' + route, {
      method, body: JSON.stringify(body),
      headers: { Origin: base, Cookie: 'memory_session=' + session, 'Content-Type': 'application/json', ...headers },
    });
    const result = await response.json();
    assert.equal(response.status, status, method + ' ' + route + ' ' + (result.error ?? ''));
    return result;
  }
  return { api, store, user, work, personal };
}

test('Crew connections never appear as file recipients or accept file grants', async t => {
  const { store, user, work } = await fixture(t);
  const connection = { id: randomUUID(), profileId: work.id, label: 'Kiro Crew', client: 'kiro',
    permission: 'read', createdAt: Date.now(), expiresAt: Date.now() + 60000 };
  const other = { ...connection, id: randomUUID(), client: 'service' };
  store.remoteConnections = async () => [connection, other];
  const workspace = library(store, work.id);
  assert.deepEqual((await workspace.settings(user.id)).connections.map(c => c.id), [other.id]);
  await assert.rejects(workspace.settings(user.id, { id: connection.id, enabled: true }), /active connection/u);
  await workspace.settings(user.id, { id: other.id, enabled: true });
  assert.equal(await fileAccess(store, other), true);
  assert.equal(await fileAccess(store, { ...other, client: 'kiro' }), false);
});

test('dashboard links exact file revisions to decisions and messages and exposes only their metadata on the map', async t => {
  const { api, personal } = await fixture(t);
  const { memory } = await api('memories', 'POST', { title: 'Launch date', body: 'Friday', kind: 'Fact' });
  const original = fileInput('Review the quarterly projections on Wednesday.\r\n');
  const { file } = await api('files', 'POST', original);
  const path = 'files/' + file.id;
  await api(path, 'PATCH', { version: 1, memoryIds: [memory.id] });
  const next = { ...fileInput('# Friday\n\nAdjustment for the holiday.'), id: file.id, version: 1 };
  const { file: current } = await api('files', 'POST', next);
  assert.equal(current.version, 2);
  assert.deepEqual(current.memoryIds, [memory.id]);
  await api('files', 'POST', next, 409);
  const retrieval = await api(path + '/1');
  assert.equal(retrieval.data, original.data);
  assert.equal(retrieval.text, Buffer.from(original.data, 'base64').toString());
  const hits = await api('files?query=holiday');
  assert.equal(hits.files[0].id, file.id);
  assert.match(hits.files[0].excerpt, /holiday/);
  assert.ok(hits.files[0].location);
  assert.ok(!('chunks' in hits.files[0]));
  assert.equal((await api('files?query=Wednesday')).files.length, 0);
  const message = { role: 'user', text: 'Confidential conversation', memoryIds: [memory.id],
    files: [{ id: file.id, version: 1, role: 'referenced' }] };
  const { conversation } = await api('conversations', 'POST', { title: 'Plan', messages: [message] });
  const append = { id: conversation.id, title: 'Plan', version: 1,
    messages: [{ role: 'assistant', text: 'Done!', files: [{ id: file.id, version: 2, role: 'generated' }] }] };
  await api('conversations', 'POST', append);
  await api('conversations', 'POST', append, 409);
  const thread = 'conversations/' + conversation.id;
  assert.equal((await api(thread)).conversation.messages.length, 2);
  assert.equal((await api('conversations?query=Confidential')).conversations[0].id, conversation.id);
  assert.deepEqual((await api(path)).versions.map(x => x.version), [2, 1]);
  assert.equal((await api(path)).conversations[0].id, conversation.id);
  const metadata = await api('file-graph');
  assert.doesNotMatch(JSON.stringify(metadata), /holiday|Confidential|Wednesday/i);
  const nodes = fileNodes([memory], metadata);
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes[2].links.map(l => l.type), ['message_memory', 'referenced', 'generated']);
  assert.equal(nodes[0].links.length, 2);
  assert.deepEqual(await api('file-graph', 'GET', undefined, 200, personal.id), { files: [], conversations: [] });
  for (const route of [path, path + '/1', thread]) await api(route, 'GET', undefined, 404, personal.id);
  await api('conversations', 'POST', { title: 'Invalid', messages: [message] }, 404, personal.id);
  await api('files', 'POST', { ...original, memoryIds: [memory.id] }, 404, personal.id);
  await api('conversations', 'POST', { title: 'Invalid', messages: [{ ...message,
    files: [{ id: file.id, version: 3, role: 'generated' }] }] }, 404);
  await api(path, 'DELETE');
  await api(path + '/1', 'GET', undefined, 404);
  assert.equal((await api('files')).usedBytes, 0);
  assert.equal((await api(thread)).conversation.messages[0].text, message.text);
  await api(thread, 'DELETE');
  assert.deepEqual(await api('file-graph'), { files: [], conversations: [] });
  assert.equal((await api('memories/' + memory.id)).memory.body, 'Friday');
});

test('upload validation, origin, unapproved grants, maximum file, quota accounting and corruption', async t => {
  const { api, store, work } = await fixture(t);
  for (const name of ['../bad', 'p\\file.js', '..', 'evil\u202Etxt.exe', '/path']) {
    await api('files', 'POST', { ...fileInput('a'), name }, 400);
  }
  await api('files', 'POST', { name: 'test.txt', data: '!!' }, 400);
  await api('files', 'POST', fileInput('a'), 403, work.id, { Origin: 'https://example.invalid' });
  await api('files', 'GET', undefined, 401, work.id, { Cookie: '' });
  await api('file-settings', 'PUT', { id: randomUUID(), enabled: true }, 404);
  await api('file-settings', 'PUT', { retentionDays: -1 }, 400);
  const max = 3145728;
  const data = Buffer.alloc(max, 0xfa).toString('base64');
  const { file } = await api('files', 'POST', { name: 'blob.bin', data });
  assert.equal((await api('files/' + file.id + '/1')).data, data);
  const usage = await api('files');
  assert.equal(usage.usedBytes, max);
  await api('files', 'POST', { name: 'blob.bin', data: data + 'mA==' }, 400);
  store.db.prepare("UPDATE library SET bytes=? WHERE profile_id=? AND key LIKE 'revision#%'").run(Buffer.from('bad'), work.id);
  await api('files/' + file.id + '/1', 'GET', undefined, 502);
});

test('expired files are inaccessible before reclamation and competing revisions never overwrite one another', async t => {
  const { api, store, work } = await fixture(t);
  await api('file-settings', 'PUT', { retentionDays: 30 });
  const { file } = await api('files', 'POST', fileInput('immutable'));
  assert.equal(file.expiresAt - file.createdAt, 30 * 86400000);
  const lib = library(store, work.id);
  const concurrent = await Promise.allSettled(['one', 'two'].map(text =>
    lib.saveFile({ ...fileInput(text), id: file.id, version: file.version })));
  assert.equal(concurrent.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal((await lib.download(file.id, 1)).text, 'immutable');
  assert.equal((await lib.files()).usedBytes, 12);
  t.mock.method(Date, 'now', () => file.expiresAt + 1);
  await assert.rejects(lib.download(file.id, 1), { status: 404 });
  assert.equal((await lib.graph()).files.length, 0);
  assert.equal((await lib.files('immutable')).usedBytes, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM library WHERE key != 'state'").get().n, 0);
});

test('16 MiB staged uploads require an owner and valid parts, and return verified byte pages', async t => {
  const { api, personal, work, store } = await fixture(t);
  const { maxFileBytes } = await api('files');
  assert.equal(maxFileBytes, 16 * 1024 * 1024);
  await api('file-uploads', 'POST', { name: 'invalid.bin', size: maxFileBytes + 1 }, 400);
  const bytes = Buffer.alloc(maxFileBytes, 0x51);
  bytes[0] = 0x01;
  bytes[bytes.length - 1] = 0xf1;
  const start = { name: 'large.bin', size: bytes.length };
  const { uploadId, parts, chunkBytes } = await api('file-uploads', 'POST', start);
  const path = 'file-uploads/' + uploadId;
  const part = index => ({ index, data: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64') });
  await api(path + '/complete', 'POST', {}, 409);
  await api(path, 'POST', part(parts - 1), 404, personal.id);
  await api(path, 'POST', part(parts - 1), 403, work.id, { Origin: 'https://example.invalid' });
  await api(path, 'POST', { index: 0, data: 'QQ==' }, 400);
  await api(path, 'POST', part(parts), 400);
  assert.equal((await api('files')).usedBytes, 0);
  for (let i = parts - 1; i >= 0; i--) await api(path, 'POST', part(i), 200);
  await api(path, 'POST', part(0), 200);
  await api(path, 'POST', { ...part(1), index: 0 }, 409);
  const { file } = await api(path + '/complete', 'POST', {});
  await api(path + '/complete', 'POST', {}, 404);
  assert.equal((await api('files')).usedBytes, bytes.length);
  assert.equal(store.db.prepare("SELECT count(*) n FROM library WHERE key LIKE 'part#%' OR key LIKE 'upload#%'").get().n, 0);
  const url = 'files/' + file.id + '/1?part=';
  await api(url + parts, 'GET', undefined, 400);
  for (let i = 0; i < parts; i++) {
    const result = await api(url + i);
    assert.equal(result.part, i);
    assert.equal(result.parts, parts);
    assert.ok(result.data === part(i).data);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4 * 1024 * 1024);
  }
  store.db.prepare("UPDATE library SET bytes=? WHERE profile_id=? AND key LIKE 'revision#%'")
    .run(Buffer.alloc(bytes.length), work.id);
  await api(url + 1, 'GET', undefined, 502);
});

test('checksums, upload cancellation and expiration leave the library unchanged', async t => {
  const { api, work, store } = await fixture(t);
  const start = { name: 'incomplete.bin', size: 1, sha256: 'a'.repeat(64) };
  const { uploadId, expiresAt } = await api('file-uploads', 'POST', start);
  const path = 'file-uploads/' + uploadId;
  await api(path, 'POST', { index: 0, data: 'QQ==' }, 200);
  await api(path + '/complete', 'POST', {}, 422);
  await api(path, 'DELETE');
  await api(path, 'DELETE', undefined, 404);
  const pending = await api('file-uploads', 'POST', start);
  await api('file-uploads/' + pending.uploadId, 'POST', { index: 0, data: 'QQ==' }, 200);
  const lib = library(store, work.id);
  t.mock.method(Date, 'now', () => expiresAt + 60_000);
  await assert.rejects(lib.assembleUpload(pending.uploadId), { status: 404 });
  assert.equal((await lib.files()).usedBytes, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM library WHERE key LIKE 'part#%' OR key LIKE 'upload#%'").get().n, 0);
});

test('OCR reindexes only current revisions and preserves bytes, file links and source versions', async t => {
  const { api } = await fixture(t);
  const { memory } = await api('memories', 'POST', { title: 'Notes', body: 'Agenda', kind: 'Note' });
  const input = { name: 'scan.pdf', data: Buffer.from('bad pdf').toString('base64'), memoryIds: [memory.id] };
  const { file } = await api('files', 'POST', input);
  const path = 'files/' + file.id;
  const ocr = { version: 1, ocrPages: ['', 'The penguin exhibit is open.'], ocrTruncated: true };
  const result = await api(path + '/reindex', 'POST', ocr, 200);
  assert.equal(result.file.ocr, true);
  assert.equal(result.file.truncated, true);
  assert.deepEqual(result.file.memoryIds, [memory.id]);
  const match = (await api('files?query=penguin')).files[0];
  assert.equal(match.location, 'OCR · Page 2');
  const download = await api(path + '/1');
  assert.equal(download.data, input.data);
  assert.equal(download.text, ocr.ocrPages.join('\n\n'));
  assert.equal(download.partial, true);
  await api(path + '/reindex', 'POST', { version: 1 }, 422);
  assert.ok((await api('files?query=penguin')).files.length);
  await api(path + '/reindex', 'POST', { ...ocr, ocrPages: ['a'.repeat(76801)] }, 400);
  await api('files', 'POST', { ...fileInput('Replacement'), id: file.id, version: 1 });
  await api(path + '/reindex', 'POST', ocr, 409);
  await api(path + '/reindex', 'POST', { ...ocr, version: 2 }, 400);
  await api(path + '/reindex', 'POST', { version: 2 }, 200);
  assert.deepEqual((await api('files?query=penguin')).files, []);
  assert.equal((await api(path + '/1')).text, ocr.ocrPages.join('\n\n'));
  assert.equal((await api(path)).versions.length, 2);
});

test('preview reports clipped raw text and conversation snippets identify late matches', async t => {
  const { api } = await fixture(t);
  const { file } = await api('files', 'POST', fileInput('x'.repeat(79999) + '🌱'));
  const page = await api('files/' + file.id + '/1');
  assert.equal(page.partial, true);
  assert.equal(page.text.length, 79999);
  assert.ok(page.text.isWellFormed());
  const { conversation } = await api('conversations', 'POST', {
    title: 'Daily notes', messages: [{ role: 'user', text: 'day '.repeat(200) + 'penguin' }],
  });
  const [hit] = (await api('conversations?query=penguin')).conversations[0].messages;
  assert.equal(hit.id, conversation.messages[0].id);
  assert.equal(hit.match, true);
  assert.match(hit.text, /penguin/u);
});
