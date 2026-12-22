import assert from 'node:assert/strict';
import test from 'node:test';
import { candidate, captureId } from '../src/auto-save.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { saveRequest } from '../src/save-receipts.js';
import { projectMembers } from '../src/memory-graph.js';
import { Store } from '../src/store.js';

const start = 'We are starting Project Atlas.';
const decision = 'For Project Atlas, we chose PostgreSQL.';
const next = 'Next step for Project Atlas is to migrate invoices.';

function local(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initialInvite('owner@example.test', 'invite', now, now + 60_000);
  const owner = store.acceptInvite('invite', 'hash', 'session', now, now + 60_000);
  const [work, other] = store.profiles(owner.id).map(row => row.id);
  const grant = (profile, permission) => store.createGrant(profile, { label: 'Agent', permission },
    profile + permission, now, now + 60_000);
  const editor = grant(work, 'edit');
  const save = (statement, request) => store.autoSave(work, statement, editor.label, editor, request);
  return { store, work, other, owner, editor, grant, save };
}

test('project checkpoints atomically link to the pinned project without editing its content', async t => {
  const { store, work, editor, save } = local(t);
  const root = save(start);
  assert.equal(root.id, captureId(work, candidate(start)));
  const original = store.memory(work, root.id, true);
  assert.equal(original.title, 'Project · Atlas');
  assert.ok(store.updateGraph(work, [{ ...original, links: [], status: 'pinned' }]));
  const request = saveRequest(store, editor, 'checkpoint', 'auto_save_memory', decision);
  const first = save(decision, request);
  assert.deepEqual(await request.prior(), { status: 'saved', id: first.id });
  // A receipt conflict must roll back both the new row and the anchor revision.
  const reused = saveRequest(store, editor, 'checkpoint', 'auto_save_memory', next);
  assert.throws(() => save(next, reused), /UNIQUE constraint/u);
  assert.equal(store.memory(work, captureId(work, candidate(next))), undefined);
  assert.equal(store.memory(work, root.id, true).graphVersion, 2);
  const second = save(next);
  assert.deepEqual(save(decision), { status: 'duplicate', id: first.id });
  assert.deepEqual(save(start), { status: 'duplicate', id: root.id });
  const links = [first, second].map(({ id }) => ({ type: 'part_of', from: id, to: root.id }));
  const members = await projectMembers(store, work, root.id);
  assert.deepEqual(store.memory(work, root.id, true), { ...original, status: 'pinned', graphVersion: 3 });
  assert.deepEqual(new Set(members.get(root.id).links), new Set(links));
  for (const edge of links) {
    const member = members.get(edge.from);
    assert.deepEqual(member.links, [edge]);
    assert.equal(member.graphVersion, 1);
    assert.equal(member.version, 1);
  }
  assert.ok(store.undoCapture(work, first.id, first.receipt));
  assert.deepEqual((await projectMembers(store, work, root.id)).get(root.id).links, links.slice(1));
  assert.equal(store.memory(work, root.id, true).graphVersion, 3);
});

test('automatic project writes require a current edit grant and one matching start in this profile', async t => {
  const { store, work, other, editor, owner, grant, save } = local(t);
  const writer = grant(work, 'write');
  for (const connection of [undefined, writer, { ...writer, permission: 'edit' }]) {
    assert.deepEqual(store.autoSave(work, start, 'Agent', connection), { status: 'skipped' });
  }
  const otherEditor = grant(other, 'edit');
  assert.equal(store.autoSave(other, start, 'Other', otherEditor).status, 'saved');
  const request = saveRequest(store, editor, 'skip', 'auto_save_memory', decision);
  assert.deepEqual(save(decision, request), { status: 'skipped' });
  assert.deepEqual(await request.prior(), { status: 'skipped' });
  assert.equal(store.organizerRows(work).length, 0);
  const existing = store.createMemory(work, { ...candidate(start).input, body: 'Manual project.' }, 'user', 'Owner', Date.now());
  assert.deepEqual(save(start), { status: 'skipped' });
  assert.ok(store.deleteMemory(work, existing.id));
  const root = save(start);
  assert.deepEqual(store.autoSave(work, decision, 'Agent', writer), { status: 'skipped' });
  assert.deepEqual(save('For Project Beacon, we chose PostgreSQL.'), { status: 'skipped' });
  const sameTitle = store.createMemory(work, { ...candidate(start).input, body: 'A second plan.' }, 'user', 'Owner', Date.now());
  assert.deepEqual(save(next), { status: 'skipped' });
  assert.ok(store.deleteMemory(work, sameTitle.id));
  const manual = store.createMemory(work, candidate(start).input, 'user', 'Owner', Date.now());
  assert.deepEqual(save(next), { status: 'skipped' });
  assert.ok(store.deleteMemory(work, manual.id));
  const explicit = store.createMemory(work, candidate(decision).input, 'user', 'Owner', Date.now());
  assert.deepEqual(save(decision), { status: 'duplicate', id: explicit.id });
  assert.equal(store.memory(work, explicit.id, true).links, undefined);
  assert.ok(store.setAutoSave(owner.id, editor.id, false, Date.now()));
  assert.equal(save(next), null);
  assert.equal(store.memory(work, root.id, true).links, undefined);
});

test('archived or renamed anchors reject captures and active projects grow past the graph limit', async t => {
  const { store, work, save } = local(t);
  const root = save(start);
  const status = status => store.updateGraph(work, [{ ...store.memory(work, root.id, true), status, links: [] }]);
  assert.ok(status('archived'));
  assert.deepEqual(save(start), { status: 'skipped' });
  assert.deepEqual(save(decision), { status: 'skipped' });
  assert.ok(status('active'));
  const rename = title => store.editMemory(work, root.id, { ...candidate(start).input, title,
    version: store.memory(work, root.id).version }, Date.now(), 'Owner');
  rename('Reassigned');
  assert.deepEqual(save(decision), { status: 'skipped' });
  rename('Project · Atlas');
  for (let i = 1; i <= 24; i++) assert.equal(save('For Project Atlas, we chose option ' + i + '.').status, 'saved');
  assert.equal(save(next).status, 'saved');
  assert.equal(store.organizerRows(work).length, 26);
  assert.equal((await projectMembers(store, work, root.id)).size, 26);
  assert.equal(store.memory(work, root.id, true).links, undefined);
});

test('hosted project writes guard both revisions, current access and receipt in one transaction', async () => {
  const profile = 'work', pk = 'USER#owner';
  const grant = { id: 'agent', profileId: profile, label: 'Agent', permission: 'edit', autoSave: true };
  const entry = candidate(start);
  const id = captureId(profile, entry), sk = 'MEMORY#work#' + id;
  const anchor = { pk, sk, ...entry.input, id, version: 1, graphVersion: 3, createdAt: 2, updatedAt: 2, status: 'pinned' };
  let writes, truncated = false;
  const client = { async send({ constructor, input }) {
    switch (constructor.name) {
      case 'GetCommand':
        assert.equal(input.Key.pk, pk);
        return input.Key.sk === 'KEYWORD_REV#work' ? { Item: { revision: 'initial' } } : {};
      case 'QueryCommand': {
        const prefix = input.ExpressionAttributeValues[':prefix'];
        assert.ok(input.ConsistentRead && input.Limit <= 25);
        assert.ok(prefix.startsWith('CAPTURE#work#'));
        return prefix === 'CAPTURE#work#' + entry.subject + '#'
          ? { Items: [{ id }], ...(truncated && { LastEvaluatedKey: { pk, sk: prefix + id } }) } : { Items: [] };
      }
      case 'BatchGetCommand':
        assert.deepEqual(input.RequestItems.test.Keys, [{ pk, sk }]);
        return { Responses: { test: [anchor] } };
      case 'TransactWriteCommand':
        writes = input.TransactItems;
        return {};
      default: assert.fail('Unexpected operation ' + constructor.name);
    }
  } };
  const store = new DynamoStore(client, 'test', 'owner', async () => [1]);
  store.listMemories = async (selected, options) => {
    assert.equal(selected, profile);
    assert.equal(options.limit, 20);
    assert.equal(options.embedQuery(), null);
    return { items: [anchor], nextOffset: null };
  };
  const request = saveRequest(store, grant, 'request', 'auto_save_memory', decision);
  const saved = await store.autoSave(profile, decision, grant.label, grant, request);
  assert.equal(saved.status, 'saved');
  const keys = writes.map(op => (op.Put?.Item ?? op.Update?.Key ?? op.ConditionCheck.Key).sk);
  assert.equal(keys.length, new Set(keys).size);
  const check = writes[keys.indexOf('REMOTE_CONNECTION#agent')].ConditionCheck;
  assert.match(check.ConditionExpression, /autoSave = :yes.*#permission = :e/u);
  assert.equal(check.ExpressionAttributeValues[':e'], 'edit');
  const member = writes[keys.indexOf('MEMORY#work#' + saved.id)].Put.Item;
  const update = writes[keys.indexOf(sk)].Update;
  const ref = writes[keys.indexOf('LIBRARY#work#members#' + id + '#' + saved.id)].Put.Item;
  assert.deepEqual([ref.from, ref.to, ref.memberCreated, ref.projectCreated], [saved.id, id, member.createdAt, 2]);
  assert.equal(member.links, undefined);
  assert.equal(member.graphVersion, 1);
  assert.deepEqual(update.ExpressionAttributeValues, { ':v': 1, ':g': 3, ':created': 2,
    ':links': [], ':next': 4, ':status': 'pinned' });
  assert.equal(writes[keys.indexOf('KEYWORD_REV#work')].Put.ExpressionAttributeValues[':expected'], 'initial');
  assert.equal(writes[keys.findIndex(key => key.startsWith('LIBRARY#work#save#'))].Put.Item.id, saved.id);
  assert.ok(keys.includes('BLOCKED#work'));
  truncated = true;
  assert.deepEqual(await store.autoSave(profile, next, grant.label, grant), { status: 'skipped' });
  assert.ok(writes.every(op => op.ConditionCheck));
});
