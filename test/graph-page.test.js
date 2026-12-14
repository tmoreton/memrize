import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { DynamoStore } from '../src/dynamo-store.js';
import { createApp } from '../src/http.js';
import { changeGraph } from '../src/memory-graph.js';
import { digest, token } from '../src/security.js';
import { Store } from '../src/store.js';

const note = { title: 'Release plan', body: 'Private instructions', kind: 'Note' };

function workspace(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now(), expires = now + 60_000, session = token();
  store.initialInvite('owner@example.test', 'invite', now, expires);
  const owner = store.acceptInvite('invite', 'password', digest(session), now, expires);
  const [{ id: work }, { id: personal }] = store.profiles(owner.id);
  const save = (profile = work) => store.createMemory(profile, note, 'user', owner.email, now).id;
  return { store, work, personal, now, expires, session, save };
}

test('the profile graph requires its owner and reflects saved links, status, edits and deletion', async t => {
  const { store, work, personal, now, expires, session, save } = workspace(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/profiles/${work}/graph`;
  const get = (cookie, query = '') => fetch(url + query, { headers: cookie ? { Cookie: 'memory_session=' + cookie } : {} });
  const other = token();
  store.invite('other@example.test', 'other', now, expires);
  store.acceptInvite('other', 'password', digest(other), now, expires);
  assert.equal((await get()).status, 401);
  assert.equal((await get(other)).status, 404);
  assert.equal((await get(session, '?after=invalid')).status, 400);
  save(personal);
  assert.deepEqual(await (await get(session)).json(), { items: [], next: null });
  const from = save(), to = save();
  const link = { from, to, type: 'supersedes' };
  assert.ok((await changeGraph(store, work, from, { action: 'link', ...link })).ok);
  assert.ok((await changeGraph(store, work, from, { action: 'status', status: 'pinned' })).ok);
  store.editMemory(work, from, { ...note, title: 'Next release', version: 1 }, now + 1, 'private editor');
  const response = await get(session);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { items, next } = await response.json();
  assert.equal(next, null);
  assert.equal(items.length, 2);
  const after = await get(session, '?after=' + items[0].id);
  assert.deepEqual(await after.json(), { items: [items[1]], next: null });
  assert.deepEqual(items.find(row => row.id === from),
    { id: from, title: 'Next release', kind: 'Note', updatedAt: now + 1, status: 'pinned', links: [link] });
  const prior = { id: to, title: note.title, kind: note.kind, updatedAt: now };
  assert.deepEqual(items.find(row => row.id === to), { ...prior, status: 'superseded', links: [link] });
  store.deleteMemory(work, from);
  assert.deepEqual(await (await get(session)).json(), { items: [{ ...prior, status: 'active', links: [] }], next: null });
  store.deleteSession(digest(session));
  assert.equal((await get(session)).status, 401);
});

test('SQLite pages remain stable after deleting the cursor and never read Stash bodies', t => {
  const { store, work, save } = workspace(t);
  const ids = store.transaction(() => Array.from({ length: 301 }, () => save()).sort());
  // Loading a body here would fail because there is no mounted Stash.
  store.db.prepare("UPDATE memories SET stash_ref = 'unmounted' WHERE profile_id = ?").run(work);
  const first = store.graphPage(work);
  assert.equal(first.items.length, 150);
  assert.equal(first.next, first.items.at(-1).id);
  store.deleteMemory(work, first.next);
  const second = store.graphPage(work, first.next);
  const last = store.graphPage(work, second.next);
  assert.equal(last.next, null);
  assert.deepEqual([...first.items, ...second.items, ...last.items].map(row => row.id), ids);
});

test('only dashboard searches and lists can opt in to link metadata without changing results', async t => {
  const { store, work, now, expires, session, save } = workspace(t);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = '/api/profiles/' + work;
  const headers = { Cookie: 'memory_session=' + session };
  const edge = { from: save(), to: save(), type: 'depends_on' };
  const isolated = save();
  await changeGraph(store, work, edge.from, { action: 'link', ...edge });
  await changeGraph(store, work, edge.to, { action: 'status', status: 'archived' });
  async function read(url, auth = headers) {
    const response = await fetch(origin + url, { headers: auth });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  }
  const query = '/memories?q=Release&kind=Note';
  const normal = await read(path + query);
  assert.equal(normal.length, 2);
  assert.ok(normal.every(row => !('links' in row) && row.id !== edge.to));
  const search = await read(path + query + '&links=1');
  assert.deepEqual(search.map(({ links, ...item }) => item), normal);
  assert.deepEqual(search.find(row => row.id === edge.from).links, [edge]);
  assert.deepEqual(search.find(row => row.id === isolated).links, []);
  const list = await read(path + '/memories?links=1');
  assert.deepEqual(list.find(row => row.id === edge.to).links, [edge]);
  const chat = await read(path + '/chatgpt-memories?links=1', { ...headers, 'X-Memrize-Client': 'chatgpt' });
  assert.ok(chat.every(row => !('links' in row)));
  const bearer = 'mem_' + token();
  store.createGrant(work, { label: 'Agent', permission: 'read' }, digest(bearer), now, expires);
  const agent = await read('/api/agent/memories?links=1', { Authorization: 'Bearer ' + bearer });
  assert.ok(agent.every(row => !('links' in row)));
});

test('DynamoDB loads one projected page per request within the account and profile partition', async () => {
  const pk = 'USER#owner', prefix = 'MEMORY#work#';
  const key = { pk, sk: prefix + 'one' };
  const edge = { from: 'one', to: 'two', type: 'depends_on' };
  const legacy = { id: 'one', title: note.title, kind: note.kind, updatedAt: 12 };
  let requests = 0;
  const client = { async send(command) {
    assert.equal(command.constructor.name, 'QueryCommand');
    const input = command.input;
    assert.equal(input.TableName, 'qa');
    assert.equal(input.ConsistentRead, true);
    assert.equal(input.Limit, 150);
    assert.equal(input.KeyConditionExpression, 'pk = :pk AND begins_with(sk, :prefix)');
    assert.deepEqual(input.ExpressionAttributeValues, { ':pk': pk, ':prefix': prefix });
    const fields = input.ProjectionExpression.split(/,\s*/u).map(name => input.ExpressionAttributeNames[name]);
    assert.deepEqual(fields.sort(), ['id', 'kind', 'links', 'source', 'sourceLabel', 'status', 'title', 'updatedAt', 'version']);
    if (requests++ === 0) {
      assert.equal(input.ExclusiveStartKey, undefined);
      return { Items: [legacy], LastEvaluatedKey: key };
    }
    assert.deepEqual(input.ExclusiveStartKey, key);
    return { Items: [{ ...legacy, id: 'two', body: note.body, autoReceipt: 'private', graphVersion: 2,
      source: 'agent', sourceLabel: 'Codex · Sync · private', version: 1,
      status: 'archived', links: [{ ...edge, extra: 'private' }] }] };
  } };
  const store = new DynamoStore(client, 'qa', 'owner', assert.fail);
  const first = await store.graphPage('work');
  assert.deepEqual(first, { items: [{ ...legacy, status: 'active', links: [] }], next: 'one' });
  assert.deepEqual(await store.graphPage('work', first.next), {
    items: [{ ...legacy, id: 'two', status: 'archived', links: [edge], synced: true }], next: null,
  });
  assert.equal(requests, 2);
});

test('the graph marks initial history sync captures without serving grant labels or bodies', t => {
  const { store, work, now } = workspace(t);
  const id = store.createMemory(work, note, 'agent', 'Codex · Sync · private', now).id;
  assert.deepEqual(store.graphPage(work).items, [{ id, kind: note.kind, title: note.title, updatedAt: now,
    status: 'active', links: [], synced: true }]);
  store.editMemory(work, id, { ...note, version: 1, title: 'Edited' }, now + 1, 'Owner');
  assert.equal(store.graphPage(work).items[0].synced, undefined);
});
