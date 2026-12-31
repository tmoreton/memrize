import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { createApp } from '../src/http.js';
import { digest, token, sessionCookie } from '../src/security.js';
import { attachReceipts, readHistory, historyLimit, recordResults } from '../src/read-history.js';
import { reviewPage } from '../src/review.js';
import { reviewIndex, usageSummary } from '../public/review-index.js';

async function dashboard(t) {
  const store = new Store(':memory:');
  const now = Date.now(), session = token(), access = 'mem_' + token();
  store.initialInvite('health@example.test', 'invite', now, now + 120000);
  const owner = store.acceptInvite('invite', 'unused', digest(session), now, now + 120000);
  const [work, other] = store.profiles(owner.id);
  const grant = store.createGrant(work.id, { permission: 'read', label: 'Client' }, digest(access), now, now + 120000);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const api = async (path, data, expected = 200, profile = work.id, agent = false) => {
    const response = await fetch(origin + '/api/profiles/' + profile + path, {
      method: data ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json',
        ...(agent ? { Authorization: 'Bearer ' + access } : { Cookie: sessionCookie(session).split(';')[0] }) },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(response.status, expected);
    return response.json();
  };
  const rpc = async (name, args) => {
    const response = await fetch(origin + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + access },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }) });
    return (await response.json()).result;
  };
  const add = (title, body, index) => store.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'Test',
    now + index, '00000000-0000-4000-8000-' + String(index).padStart(12, '0'));
  return { api, rpc, store, owner, grant, work, other, add };
}

test('the owner sees exact reads after intervening calls, while agents and other profiles cannot inspect the log', async t => {
  const { store, work, other, grant, owner, api, rpc, add } = await dashboard(t);
  const first = add('Orchard', 'Frost in March.', 1);
  const second = add('Garden', 'Roses in June.', 2);
  const third = add('Pond', 'Water lilies.', 3);
  const receipt = async () => (await api('/agent-access?receipt=' + first.id)).connections[0];
  assert.equal((await receipt()).openReceipt, 0);
  const page = await rpc('search_memory', { query: 'Orchard' });
  assert.equal(page.structuredContent.results[0].id, first.id);
  assert.equal((await receipt()).openReceipt, 0);
  const data = await rpc('get_memory', { id: first.id });
  assert.equal(data.structuredContent.memory.id, first.id);
  assert.doesNotMatch(JSON.stringify(data), /[Rr]eceipt|connectionId|sequence/u);
  await rpc('get_memory', { id: second.id });
  await rpc('get_memory', { id: randomUUID() });
  const after = await receipt();
  assert.equal(after.lastLookupId, second.id);
  assert.equal(after.openReceipt, 2);
  await rpc('get_memory', { id: first.id });
  assert.ok((await receipt()).openReceipt > after.openReceipt);
  const { events } = await api('/read-history');
  assert.equal(events.length, 4);
  assert.deepEqual(events[3].matches, [first.id]);
  assert.equal(events[3].delivery, 'preview');
  assert.deepEqual(events[3].versions, { [first.id]: 1 });
  assert.equal(events[0].delivery, 'open');
  assert.deepEqual(events[0].versions, { [first.id]: 1 });
  assert.ok(events.every(row => row.connectionId === grant.id));
  assert.doesNotMatch(JSON.stringify(events), /Frost|Orchard|Garden|March|health@example|Client/u);
  const index = reviewIndex();
  (await api('/review?scan=1')).items.forEach(index.add);
  const usage = usageSummary(index.results().notes, events);
  assert.equal(usage.opened.get(first.id), 2);
  assert.equal(usage.returned.get(first.id), 1);
  assert.deepEqual(usage.unseen.map(row => row.id), [third.id]);
  assert.deepEqual((await api('/read-history', null, 200, other.id)).events, []);
  await api('/read-history', null, 401, work.id, true);
  await api('/review?scan=1', null, 401, work.id, true);
  await api('/read-history', null, 404, randomUUID());
  await api('/agent-access?receipt=invalid', null, 400);
  store.revokeGrant(owner.id, grant.id);
  assert.equal(await store.recordRead(grant.id, work.id, first.id), false);
  assert.equal((await api('/read-history')).events.length, 4);
  assert.equal(await receipt(), undefined);
});

test('linked memory previews are results, and an archived profile cannot record a new open', async t => {
  const { store, work, grant, api, rpc, add } = await dashboard(t);
  const a = add('Schedule', 'Tuesday.', 1);
  const b = add('Location', 'Orchard.', 2);
  await api('/memories/' + a.id + '/related', { action: 'link', type: 'depends_on', from: a.id, to: b.id });
  await rpc('get_related_memories', { id: a.id });
  const { events } = await api('/read-history');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].matches, [b.id]);
  assert.equal(events[0].memoryId, undefined);
  store.db.prepare('UPDATE profiles SET archived_at = ? WHERE id = ?').run(Date.now(), work.id);
  assert.equal(store.recordRead(grant.id, work.id, a.id), false);
  assert.equal((await readHistory(store, work.id)).events.length, 1);
  await api('/read-history', null, 404);
});

test('full review carries duplicates, conflicts and other suggestions across cursors and revalidates at approval', async t => {
  const { add, api, store, work } = await dashboard(t);
  const first = add('Orchard', 'This is the older copy.', 1);
  const preference = add('Display', 'I prefer dark mode.', 2);
  const { id: related } = add('Orchard launch schedule', 'Monday', 3);
  const long = 'a'.repeat(180);
  add('Long one', long + 'b', 4);
  for (let i = 5; i <= 255; i++) add('Item ' + i, 'Seed ' + i, i);
  const copy = add('Different title', 'This is  the OLDER copy.', 256);
  const conflict = add('Theme', 'I prefer light mode.', 257);
  const time = add('Permit', long + ' Valid until 2020-02-29.', 258);
  const match = add('Orchard launch date', 'Friday', 259);
  const invalid = add('Invalid date', 'Expires 2022-02-29.', 260);
  add('Long two', long + 'c', 261);
  const index = reviewIndex();
  let cursor;
  do {
    const page = await api('/review?scan=1' + (cursor ? '&after=' + cursor : ''));
    assert.ok(page.items.length <= 50);
    assert.ok(page.items.every(row => !('body' in row)));
    page.items.forEach(index.add);
    cursor = page.next;
  } while (cursor);
  const { notes, proposals } = index.results();
  assert.equal(notes.size, 261);
  const duplicate = proposals.find(row => row.category === 'duplicate');
  assert.equal(duplicate.from.id, copy.id);
  assert.equal(duplicate.to.id, first.id);
  assert.equal(proposals.filter(row => row.category === 'duplicate').length, 1);
  assert.ok(proposals.some(row => row.conflict && row.from.id === conflict.id && row.to.id === preference.id));
  assert.ok(proposals.some(row => row.from.id === time.id && row.category === 'expired'));
  assert.ok(!proposals.some(row => row.from.id === invalid.id && row.category === 'expired'));
  assert.ok(proposals.some(row => row.from.id === match.id && row.to.id === related));
  const approve = action => ({ key: duplicate.key, action, from: copy.id, to: first.id });
  await api('/review', approve('contradicts'), 409);
  await api('/review', approve('supersedes'));
  assert.equal(store.memory(work.id, first.id).status, 'superseded');
  const expired = proposals.find(row => row.from.id === time.id);
  store.editMemory(work.id, time.id, { ...time, body: long + ' Valid until 2099-01-01.' }, Date.now(), 'Updated');
  await api('/review', { key: expired.key, action: 'archive', from: time.id }, 409);
  await api('/review?scan=1&after=invalid', null, 400);
});

test('only unedited, unlinked sync excerpts are proposed for cleanup and owners can reverse an archive', async t => {
  const { api, work, other, store } = await dashboard(t);
  const sync = 'Codex · Sync · Test';
  const save = (body, title = body, label = sync, source = 'agent') =>
    store.createMemory(work.id, { title, body, kind: 'Fact' }, source, label, Date.now());
  const temporary = save('I am logged into my account.');
  const task = save('We need to just test it.');
  const durable = save('I prefer dark mode.');
  const edited = save('I have one installed.');
  const pinned = save('I want it globally.');
  save('I want a button.', 'Interface');
  save('I want a change.', undefined, 'Codex · History import', 'user');
  save('I need a moment.', undefined, sync, 'user');
  save('I need that.', undefined, 'Codex');
  store.editMemory(work.id, edited.id, edited, Date.now(), 'Owner');
  const status = (row, status) => api('/memories/' + row.id + '/related', { action: 'status', status });
  await status(pinned, 'pinned');
  const cleanup = items => {
    const index = reviewIndex();
    items.forEach(index.add);
    return index.results().proposals.filter(row => row.category === 'temporary');
  };
  const proposals = cleanup((await api('/review?scan=1')).items);
  assert.deepEqual(new Set(proposals.map(row => row.from.id)), new Set([temporary.id, task.id]));
  assert.ok(proposals.every(row => !row.to && /temporary or unclear/u.test(row.reason)));
  const approve = row => ({ action: 'archive', from: row.id, key: proposals.find(p => p.from.id === row.id).key });
  await api('/review', approve(temporary), 401, work.id, true);
  await api('/review', approve(temporary), 404, other.id);
  assert.equal(store.memory(work.id, temporary.id).status, undefined);
  await api('/memories/' + task.id + '/related', { action: 'link', type: 'related_to', from: task.id, to: durable.id });
  await api('/review', approve(task), 409);
  const hosted = new DynamoStore({ async send(command) {
    assert.ok(command instanceof QueryCommand);
    assert.equal(command.input.ExpressionAttributeValues[':prefix'], 'MEMORY#' + work.id + '#');
    return { Items: store.exportPage(work.id).items };
  } }, 'fixture', 'owner');
  assert.deepEqual(cleanup((await reviewPage(hosted, work.id)).items), proposals.filter(p => p.from.id === temporary.id));
  await api('/review', approve(temporary));
  assert.equal(store.memory(work.id, temporary.id).status, 'archived');
  assert.deepEqual(cleanup((await api('/review?scan=1')).items), []);
  await status(temporary, 'active');
  assert.deepEqual(store.memory(work.id, temporary.id), temporary);
  store.editMemory(work.id, temporary.id, temporary, Date.now(), 'Owner');
  await api('/review', approve(temporary), 409);
});

test('large clusters have a bounded queue, and dismissed pairs make room for others', async t => {
  const { add, store, work } = await dashboard(t);
  const index = reviewIndex();
  const pages = [];
  for (let i = 1; i <= 200; i++) add('Identical', 'Repetitive text', i);
  let cursor;
  do {
    const page = await reviewPage(store, work.id, cursor);
    pages.push(...page.items);
    page.items.forEach(index.add);
    cursor = page.next;
  } while (cursor);
  const { proposals, limited } = index.results();
  assert.equal(limited, true);
  assert.equal(proposals.length, 500);
  const hidden = new Set(proposals.map(item => item.key));
  const next = reviewIndex(hidden);
  pages.forEach(next.add);
  assert.ok(next.results().proposals.length);
  assert.ok(next.results().proposals.every(item => !hidden.has(item.key)));
});

function hostedReads(t, profile, grant) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-2' }));
  t.after(() => client.destroy());
  const slots = new Map();
  let serial = 0;
  const owner = randomUUID();
  const db = new DynamoStore(client, 'fixture', owner);
  client.send = async command => {
    const { Key, TransactItems, ExpressionAttributeValues: values } = command.input;
    if (command instanceof UpdateCommand && Key.sk === 'REMOTE_CONNECTION#' + grant) {
      assert.equal(values[':profile'], profile);
      return {};
    }
    if (command instanceof UpdateCommand) {
      assert.deepEqual(Key, db.key('PROFILE#' + profile));
      assert.match(command.input.ConditionExpression, /attribute_not_exists\(archivedAt\)/u);
      return { Attributes: { readSerial: ++serial } };
    }
    if (command instanceof TransactWriteCommand) {
      const [{ Put }, { ConditionCheck }] = TransactItems;
      assert.deepEqual(ConditionCheck.Key, db.key('BLOCKED#' + profile));
      assert.match(Put.ConditionExpression, /#seq < :next/u);
      slots.set(Put.Item.sk, Put.Item);
      return {};
    }
    if (command instanceof QueryCommand) {
      assert.equal(values[':pk'], db.pk);
      return { Items: [...slots.values()].filter(row => row.sk.startsWith(values[':prefix'])) };
    }
    throw new Error('Unexpected storage call');
  };
  return db;
}

test('local and hosted history rotate at the same bound and distinguish sample searches from exact reads', async t => {
  const { store, work, other, grant } = await dashboard(t);
  const ids = Array.from({ length: historyLimit + 2 }, () => randomUUID());
  for (const db of [store, hostedReads(t, work.id, grant.id)]) {
    for (const id of ids) await db.recordRead(grant.id, work.id, id);
    const events = (await readHistory(db, work.id)).events;
    assert.equal(events.length, historyLimit);
    assert.deepEqual(events.map(row => row.memoryId), ids.slice(2).reverse());
    assert.deepEqual((await readHistory(db, other.id)).events, []);
    await recordResults(db, grant.id, work.id, [{ id: ids[0], version: 1 }], ids[0]);
    const connections = [{ id: grant.id }, { id: randomUUID() }];
    await attachReceipts(db, work.id, connections, ids[0]);
    assert.equal(connections[0].openReceipt, 0);
    assert.equal(connections[0].sampleReceipt, ids.length + 1);
    assert.equal(connections[1].sampleReceipt, 0);
    assert.deepEqual((await readHistory(db, work.id)).events, events.slice(0, -1));
    await recordResults(db, grant.id, work.id, [{ id: ids[1], version: 7, body: 'private fixture' }], null, true);
    const [event] = (await readHistory(db, work.id)).events;
    assert.equal(event.delivery, 'context');
    assert.deepEqual(event.versions, { [ids[1]]: 7 });
    assert.doesNotMatch(JSON.stringify(event), /private fixture/u);
    const summary = usageSummary(new Map([[ids[1], { current: true, id: ids[1] }]]), [event]);
    assert.equal(summary.inContext.get(ids[1]), 1);
    assert.equal(summary.opened.size, 0);
    assert.equal(summary.unseen.length, 0);
  }
});
