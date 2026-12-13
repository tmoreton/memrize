import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { createApp } from '../src/http.js';
import { digest, token } from '../src/security.js';
import { library } from '../src/files.js';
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
