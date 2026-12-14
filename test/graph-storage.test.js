import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.js';
import { DynamoStore } from '../src/dynamo-store.js';

const note = { kind: 'Fact', title: 'Release plan', body: 'Deploy on Tuesday.' };

function local(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('owner@example.test', 'invite', now, now + 60_000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 60_000);
  const [work, personal] = store.profiles(owner.id);
  const create = (body, profile = work.id) => store.createMemory(profile, { ...note, body }, 'user', owner.email, now).id;
  return { store, owner, work: work.id, personal: personal.id, create, now };
}

function update(id, links, status = 'active', graphVersion = 0, version = 1) {
  return { id, version, graphVersion, status, links };
}

test('local graph mutations validate both ends, the edit grant, and graph and note revisions', t => {
  const { store, owner, work, personal, create, now } = local(t);
  const a = create(note.body), b = create('Deploy on Friday.'), c = create('Private', personal);
  const edge = { from: a, to: b, type: 'depends_on' };
  const cross = { ...edge, to: c };
  const pair = [update(a, [edge], 'pinned'), update(b, [edge])];
  const grant = (permission, profile) => store.createGrant(profile, { permission, label: 'test' },
    permission + profile, now, now + 60_000);
  const editor = grant('edit', work);
  grant('write', work);
  grant('edit', personal);
  assert.equal(store.updateGraph(work, [update(a, [cross]), update(c, [cross])]), false);
  assert.equal(store.updateGraph(work, [pair[0]]), false);
  assert.equal(store.updateGraph(work, [pair[0], update(b, [])]), false);
  assert.equal(store.updateGraph(work, [{ ...pair[0], createdAt: now - 1 }, pair[1]]), false);
  assert.equal(store.updateGraph(work, pair, { hash: 'write' + work }), false);
  assert.equal(store.updateGraph(work, pair, { hash: 'edit' + personal }), false);
  assert.equal(store.memory(work, a, true).graphVersion, undefined);
  const auth = { hash: 'edit' + work };
  assert.equal(store.updateGraph(work, pair, auth), true);
  assert.equal(store.updateGraph(work, pair, auth), false);
  assert.equal(store.updateGraph(work, [update(a, [], 'active', 1)]), false);
  assert.equal(store.memory(work, a).status, 'pinned');
  assert.equal(store.memory(work, a).links, undefined);
  assert.equal(store.memory(work, a).graphVersion, undefined);
  const search = store.listMemories(work, { query: 'release plan', offset: 0, limit: 5 }).items;
  assert.equal(search[0].id, a);
  assert.equal(search[0].links, undefined);
  const exported = store.exportPage(work).items;
  assert.ok(exported.every(item => !('graphVersion' in item) && item.links.length === 1));
  const edited = store.editMemory(work, a, { ...note, version: 1, body: 'Deploy on Monday.' }, now + 2, owner.email);
  assert.equal(edited.version, 2);
  assert.equal(store.history(work, a).length, 2);
  assert.deepEqual(store.memory(work, a, true).links, [edge]);
  assert.equal(store.updateGraph(work, [update(a, [edge], 'active', 1)]), false);
  const unlink = [update(a, [], 'pinned', 1, 2), update(b, [], 'active', 1)];
  store.revokeGrant(owner.id, editor.id);
  assert.equal(store.updateGraph(work, unlink, auth), false);
  assert.equal(store.updateGraph(work, unlink), true);
  assert.equal(store.memory(work, a, true).links, undefined);
  assert.equal(store.memory(work, b, true).links, undefined);
  assert.deepEqual(store.importMapping(work, [note, edited, edited]), [null, a, a]);
  assert.deepEqual(store.importMapping(personal, [edited]), [null]);
});

test('local auto-save retains retired records and still detects restored or current conflicts', t => {
  const { store, work, create } = local(t);
  const capture = city => store.autoSave(work, 'I live in ' + city + '.', 'local');
  const first = capture('Miami');
  assert.equal(store.updateGraph(work, [update(first.id, [], 'archived')]), true);
  const second = capture('Boston');
  assert.equal(second.status, 'saved');
  assert.notEqual(second.id, first.id);
  assert.equal(store.memory(work, first.id).body, 'I live in Miami.');
  assert.deepEqual(capture('Boston'), { status: 'duplicate', id: second.id });
  assert.deepEqual(capture('Miami'), { status: 'conflict', id: second.id });
  assert.equal(store.updateGraph(work, [update(first.id, [], 'active', 1)]), true);
  assert.deepEqual(capture('Boston'), { status: 'conflict', id: first.id });
  assert.equal(store.deleteMemory(work, first.id), true);
  assert.deepEqual(capture('Boston'), { status: 'duplicate', id: second.id });
  const third = create('I live in Chicago.');
  const link = { from: third, to: second.id, type: 'supersedes' };
  assert.equal(store.updateGraph(work, [update(third, [link]), update(second.id, [link], 'superseded')]), true);
  assert.deepEqual(capture('Chicago'), { status: 'duplicate', id: third });
  assert.deepEqual(capture('Boston'), { status: 'conflict', id: third });
});

test('deletion and undo remove backlinks before an automatic ID can be reused', t => {
  const { store, work, create } = local(t);
  const capture = () => store.autoSave(work, 'I prefer dark mode.', 'local');
  const { id, receipt } = capture();
  const older = create('Light mode.'), other = create('System mode.');
  const supersedes = { from: id, to: older, type: 'supersedes' };
  const contradicts = { from: older, to: other, type: 'contradicts' };
  assert.equal(store.updateGraph(work, [
    update(id, [supersedes]), update(older, [supersedes, contradicts], 'superseded'), update(other, [contradicts], 'conflicting'),
  ]), true);
  assert.equal(store.undoCapture(work, id, 'expired'), false);
  assert.equal(store.memory(work, older).status, 'superseded');
  assert.equal(store.undoCapture(work, id, receipt), true);
  assert.equal(store.memory(work, older).status, 'conflicting');
  assert.deepEqual(store.memory(work, older, true).links, [contradicts]);
  assert.equal(capture().id, id);
  assert.equal(store.memory(work, id, true).links, undefined);
  assert.equal(store.deleteMemory(work, older), true);
  assert.equal(store.memory(work, other).status, undefined);
  assert.equal(store.memory(work, other, true).links, undefined);
});

test('a dense hosted graph reads current notes in small batches and keeps making progress through partial replies', async () => {
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const history = Array.from({ length: 10 }, (_, i) => ({ version: 10 - i, body: '月'.repeat(4000) }));
  const memory = key => ({ ...key, ...note, id: key.sk.slice('MEMORY#work#'.length), version: 11, history,
    createdAt: 15, graphVersion: 2, status: 'pinned', links: [], embedding: [1] });
  const received = new Set();
  const client = { async send(command) {
    if (command.constructor.name === 'GetCommand') return { Item: memory(command.input.Key) };
    const request = command.input.RequestItems.test;
    assert.ok(request.Keys.length <= 25);
    assert.equal(request.ConsistentRead, true);
    const fields = request.ProjectionExpression.split(/,\s*/u).map(name => request.ExpressionAttributeNames[name]);
    assert.ok(!fields.includes('history') && !fields.includes('embedding'));
    for (const field of ['pk', 'sk', 'id', 'body', 'createdAt', 'version', 'graphVersion', 'links', 'status']) {
      assert.ok(fields.includes(field), field);
    }
    // Over six partial responses for each chunk. Retry only the outstanding
    // keys and reapply the projection and strong consistency every time.
    const page = request.Keys.slice(0, 3).reverse().map(key => {
      assert.ok(!received.has(key.sk));
      received.add(key.sk);
      const row = memory(key);
      return Object.fromEntries(fields.map(field => [field, row[field]]));
    });
    return { Responses: { test: page }, UnprocessedKeys: { test: { Keys: request.Keys.slice(3) } } };
  } };
  const store = new DynamoStore(client, 'test', 'owner', async () => assert.fail('Unexpected embedding'));
  const rows = await store.graphRows('work', [...ids, ids[0]]);
  assert.deepEqual(rows.map(row => row.id), ids);
  assert.ok(rows.every(row => row.status === 'pinned' && row.graphVersion === 2 && row.createdAt === 15));
  assert.deepEqual((await store.history('work', ids[0])).slice(1), history);
});

test('DynamoDB graph updates use the current profile, check grants, guard both revisions and clean up peers atomically', async () => {
  const profile = 'work';
  const pk = 'USER#owner';
  const key = id => 'MEMORY#work#' + id;
  const a = { ...note, pk, sk: key('a'), id: 'a', version: 1, createdAt: 1, updatedAt: 1, autoReceipt: 'receipt' };
  const b = { ...note, pk, sk: key('b'), id: 'b', version: 2, updatedAt: 1, graphVersion: 4, status: 'pinned' };
  const rows = new Map([[a.sk, a], [b.sk, b]]);
  let writes, reject = false, embeddings = 0;
  const client = { async send(command) {
    const input = command.input;
    switch (command.constructor.name) {
      case 'GetCommand':
        assert.ok(input.ConsistentRead);
        assert.equal(input.Key.pk, pk);
        return { Item: rows.get(input.Key.sk) };
      case 'BatchGetCommand': {
        const request = input.RequestItems.test;
        assert.ok(request.ConsistentRead);
        assert.ok(request.Keys.every(item => item.pk === pk && item.sk.startsWith(key(''))));
        return { Responses: { test: request.Keys.map(item => rows.get(item.sk)).filter(Boolean).reverse() } };
      }
      case 'TransactWriteCommand':
        writes = input.TransactItems;
        if (reject) throw Object.assign(new Error('revoked grant'), { name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
        return {};
      case 'QueryCommand':
        assert.equal(input.ExpressionAttributeValues[':prefix'], key(''));
        return { Items: [a, b] };
      default: assert.fail('Unexpected operation ' + command.constructor.name);
    }
  } };
  const store = new DynamoStore(client, 'test', 'owner', async () => { embeddings++; return [1]; });
  const edge = { from: a.id, to: b.id, type: 'supersedes' };
  const pair = [{ ...update(a.id, [edge]), createdAt: 1 }, update(b.id, [edge], 'superseded', 4, 2)];
  const connection = { id: 'agent', permission: 'edit', profileId: profile };
  assert.equal(await store.updateGraph(profile, pair, { connection: { ...connection, permission: 'write' } }), false);
  assert.equal(await store.updateGraph(profile, pair, { connection: { ...connection, profileId: 'personal' } }), false);
  assert.equal(await store.updateGraph(profile, [pair[0], { ...pair[1], graphVersion: 3 }]), false);
  assert.equal(await store.updateGraph(profile, [{ ...pair[0], createdAt: 0 }, pair[1]]), false);
  assert.equal(writes, undefined);
  reject = true;
  assert.equal(await store.updateGraph(profile, pair, { connection }), false);
  reject = false;
  assert.equal(await store.updateGraph(profile, pair, { connection }), true);
  assert.equal(embeddings, 0);
  assert.equal(writes.length, 4);
  assert.equal(writes[3].ConditionCheck.Key.sk, 'BLOCKED#' + profile);
  assert.match(writes[0].Update.ConditionExpression, /attribute_not_exists\(graphVersion\)/u);
  assert.equal(writes[0].Update.ExpressionAttributeValues[':created'], 1);
  assert.equal(writes[1].Update.ExpressionAttributeValues[':g'], 4);
  assert.equal(writes[1].Update.ExpressionAttributeValues[':v'], 2);
  assert.equal(writes[1].Update.ExpressionAttributeValues[':next'], 5);
  assert.deepEqual(writes[1].Update.ExpressionAttributeValues[':links'], [edge]);
  assert.equal(writes[2].ConditionCheck.Key.sk, 'REMOTE_CONNECTION#agent');
  assert.equal(writes[2].ConditionCheck.ExpressionAttributeValues[':permission'], 'edit');
  assert.match(writes[2].ConditionCheck.ConditionExpression, /attribute_not_exists\(revokedAt\)/u);
  Object.assign(a, { links: [edge], graphVersion: 1 });
  Object.assign(b, { links: [edge], graphVersion: 5, status: 'superseded' });
  assert.equal((await store.memory(profile, b.id)).links, undefined);
  assert.deepEqual((await store.memory(profile, b.id, true)).links, [edge]);
  const exported = (await store.exportPage(profile)).items;
  assert.deepEqual(exported[0].links, [edge]);
  assert.equal(exported[0].autoReceipt, undefined);
  assert.equal(exported[0].graphVersion, undefined);
  await store.editMemory(profile, b.id, { ...note, version: 2 }, 2, 'test');
  assert.equal(embeddings, 1);
  assert.equal(writes[0].Put.ExpressionAttributeValues[':g'], 5);
  assert.deepEqual(writes[0].Put.Item.links, [edge]);
  assert.equal(writes[0].Put.Item.status, 'superseded');
  assert.equal(await store.undoCapture(profile, a.id, 'receipt'), true);
  assert.equal(writes[0].Delete.ExpressionAttributeValues[':receipt'], 'receipt');
  assert.equal(writes[0].Delete.ExpressionAttributeValues[':g'], 1);
  assert.equal(writes[0].Delete.ExpressionAttributeValues[':created'], 1);
  assert.deepEqual(writes[1].Update.Key, { pk, sk: b.sk });
  assert.deepEqual(writes[1].Update.ExpressionAttributeValues[':links'], []);
  assert.equal(writes[1].Update.ExpressionAttributeValues[':status'], 'active');
});
