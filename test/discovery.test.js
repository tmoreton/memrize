import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { createApp } from '../src/http.js';
import { digest, token, sessionCookie } from '../src/security.js';
import { library } from '../src/files.js';

async function dashboard(t) {
  const store = new Store(':memory:');
  const now = Date.now(), value = token();
  store.initialInvite('review@example.test', 'invite', now, now + 120000);
  const owner = store.acceptInvite('invite', 'unused', digest(value), now, now + 120000);
  const [work, other] = store.profiles(owner.id);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function api(path, data, status = 200, profile = work.id) {
    const response = await fetch(origin + '/api/profiles/' + profile + path, {
      method: data ? 'POST' : 'GET', headers: { Cookie: sessionCookie(value).split(';')[0], Origin: origin,
        'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined,
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  }
  return { api, store, owner, work, other, origin };
}

test('workspace query cites stored messages and current revisions, honoring profile boundaries and file revocation', async t => {
  const { api, store, owner, work, other, origin } = await dashboard(t);
  const { memory } = await api('/memories', { title: 'Northstar', body: 'Testing', kind: 'Fact' }, 201);
  const data = Buffer.from('notes for Northstar').toString('base64');
  const { file } = await api('/files', { data, name: 'minutes.txt' }, 201);
  const { conversation } = await api('/conversations', { title: 'Timeline', messages: [
    { role: 'user', text: 'Welcome' }, { role: 'assistant', text: 'a'.repeat(600) + ' Northstar launched successfully' },
  ] }, 201);
  const { results } = await api('/search?query=Northstar');
  assert.equal(results.length, 3);
  assert.equal(results[0].id, memory.id);
  const supplement = await api('/search?resourcesOnly=1&query=Northstar&limit=20');
  assert.deepEqual(supplement.results, results.slice(1));
  await api('/search?resourcesOnly=0&query=Northstar', null, 400);
  assert.deepEqual((await api('/search?resourcesOnly=1&query=Northstar', null, 200, other.id)).results, []);
  assert.equal(results.find(r => r.id === file.id).version, 1);
  const hit = results.find(r => r.id === conversation.id);
  assert.equal(hit.messageId, conversation.messages[1].id);
  assert.match(hit.excerpt, /Northstar launched/u);
  assert.deepEqual((await api('/search?query=Northstar', null, 200, other.id)).results, []);
  await api('/search?query=Northstar', null, 404, randomUUID());
  const key = 'mem_' + token(), now = Date.now();
  const grant = store.createGrant(work.id, { label: 'Test', permission: 'read' }, digest(key), now, now + 120000);
  const access = enabled => library(store, work.id).settings(owner.id, { id: grant.id, enabled });
  const search = async () => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'search_workspace', arguments: { query: 'Northstar' } } }) });
    return (await response.json()).result;
  };
  assert.ok((await search()).isError);
  await access(true);
  assert.deepEqual((await search()).structuredContent.results, results);
  await access(false);
  assert.ok((await search()).isError);
});

test('review proposes links and expiry without writes and rejects a stale approval', async t => {
  const { api, work, other, store } = await dashboard(t);
  const now = Date.now();
  const add = (title, body, index) => store.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'Test', now + index);
  const older = add('Color', 'I prefer light mode.', 1);
  const newer = add('Display', 'I prefer dark mode.', 2);
  const expiry = add('Temporary', 'Valid until 2022-01-01.', 3);
  const a = add('Orchard launch schedule', 'Tentative dates', 4);
  const b = add('Orchard launch review', 'Roadmap', 5);
  const review = () => api('/review');
  const action = (p, action) => ({ key: p.key, from: p.from.id, to: p.to?.id, action });
  const first = await review();
  assert.deepEqual((await api('/review', null, 200, other.id)).proposals, []);
  assert.equal(first.proposals.length, 3);
  const conflict = first.proposals.find(p => p.conflict);
  assert.equal(conflict.from.id, newer.id);
  assert.equal(conflict.to.id, older.id);
  assert.equal(store.memory(work.id, older.id).status, undefined);
  await api('/review', action(conflict, 'supersedes'));
  assert.equal(store.memory(work.id, older.id).status, 'superseded');
  await api('/review', action(first.proposals.find(p => !p.to), 'archive'));
  assert.equal(store.memory(work.id, expiry.id).status, 'archived');
  const proposal = first.proposals.find(p => p.from.id === b.id);
  await api('/review', action(proposal, 'contradicts'), 409);
  store.editMemory(work.id, a.id, { title: a.title, kind: a.kind, body: 'Revised', version: 1 }, now + 6, 'QA');
  await api('/review', action(proposal, 'related_to'), 409);
  const fresh = (await review()).proposals[0];
  await api('/review', action(fresh, 'related_to'));
  assert.equal(store.memory(work.id, a.id, true).links[0].type, 'related_to');
  assert.deepEqual((await review()).proposals, []);
});
