import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { candidate, captureId } from '../src/auto-save.js';
import { DynamoStore } from '../src/dynamo-store.js';

const profile = 'work';
const owner = 'USER#owner';
const city = 'I live in Miami.';
const memory = { id: 'manual', version: 1, title: 'Home', body: city, kind: 'Fact', updatedAt: 1 };
const cityPrefix = 'CAPTURE#work#home-city#';
const cityKey = cityPrefix + memory.id;

function storeWith(dispatch) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-2' }));
  client.send = command => dispatch(command.constructor.name, command.input);
  return new DynamoStore(client, 'test', 'owner', async () => [1]);
}

test('ready profiles query only the subject, with duplicate and conflict responses matching legacy profiles', async () => {
  for (const ready of [false, true]) {
    const profileKey = 'PROFILE#' + profile;
    const stableKey = 'MEMORY#work#' + captureId(profile, candidate(city));
    const store = storeWith((name, input) => {
      assert.equal(input.ConsistentRead, true);
      if (name === 'GetCommand') {
        assert.equal(input.Key.pk, owner);
        if (input.Key.sk === profileKey) return { Item: { ...input.Key, id: profile, ...(ready && { captureIndexVersion: 1 }) } };
        assert.equal(input.Key.sk, stableKey);
        return {};
      }
      assert.equal(name, 'QueryCommand');
      assert.equal(input.ExpressionAttributeValues[':pk'], owner);
      assert.equal(input.ExpressionAttributeValues[':prefix'], ready ? cityPrefix : 'MEMORY#work#');
      return { Items: [{ pk: owner, id: memory.id, body: city }] };
    });
    assert.deepEqual(await store.autoSave(profile, city, 'test'), { status: 'duplicate', id: memory.id });
    assert.deepEqual(await store.autoSave(profile, 'I live in Boston.', 'test'), { status: 'conflict', id: memory.id });
  }
});

test('an existing automatic record is checked directly, without reading the subject or the profile', async () => {
  const id = captureId(profile, candidate(city));
  const store = storeWith((name, input) => {
    assert.equal(name, 'GetCommand');
    assert.deepEqual(input.Key, { pk: owner, sk: 'MEMORY#work#' + id });
    return { Item: { ...input.Key, ...memory, id } };
  });
  assert.deepEqual(await store.autoSave(profile, 'I live in Boston.', 'test'), { status: 'conflict', id });
});

test('edits move subject entries or update them in place, and deletes remove the entry with its memory', async () => {
  let writes;
  const store = storeWith((name, input) => {
    if (name === 'GetCommand') return { Item: { ...input.Key, ...memory } };
    assert.equal(name, 'TransactWriteCommand');
    writes = input.TransactItems;
    const keys = writes.map(op => (op.Put?.Item ?? op.Delete?.Key).sk);
    assert.equal(new Set(keys).size, keys.length, 'DynamoDB rejects two actions on one item');
    return {};
  });
  const captureWrites = () => writes.filter(op => (op.Put?.Item ?? op.Delete?.Key).sk.startsWith('CAPTURE#'));
  for (const [nextBody, nextSubject] of [['I live in Toronto.', 'home-city'], ['I prefer dark mode.', 'color-scheme'], ['Unstructured note.', null]]) {
    await store.editMemory(profile, memory.id, { ...memory, body: nextBody }, 2, 'editor');
    const ops = captureWrites();
    assert.equal(ops.some(op => op.Delete?.Key.sk === cityKey), nextSubject !== 'home-city');
    assert.equal(ops.filter(op => op.Put).length, nextSubject ? 1 : 0);
    if (nextSubject) {
      const row = ops.find(op => op.Put).Put.Item;
      assert.equal(row.sk, 'CAPTURE#work#' + nextSubject + '#' + memory.id);
      assert.equal(row.pk, owner);
      assert.equal(row.body, nextBody);
    }
  }
  assert.equal(await store.deleteMemory(profile, memory.id), true);
  assert.deepEqual(captureWrites().map(op => op.Delete.Key), [{ pk: owner, sk: cityKey }]);
});

test('a full import batch indexes each eligible memory with its ordinary record in one valid transaction', async () => {
  let writes;
  const store = storeWith((name, input) => {
    if (name === 'QueryCommand') return { Items: [] };
    assert.equal(name, 'TransactWriteCommand');
    writes = input.TransactItems;
    return {};
  });
  const items = Array.from({ length: 25 }, (_, i) => ({ kind: 'Fact', title: 'Source ' + i, body: city }));
  assert.equal(await store.importMemories(profile, items, false, 'import', 1), 25);
  assert.ok(writes.length <= 100);
  const keys = new Set(writes.map(op => op.Put.Item.sk));
  assert.equal(keys.size, writes.length);
  const imported = writes.map(op => op.Put.Item).filter(row => row.sk.startsWith('MEMORY#work#'));
  assert.equal(imported.length, 25);
  for (const row of imported) assert.ok(keys.has(cityPrefix + row.id));
});

test('legacy backfill survives a concurrent edit or delete and marks the profile ready after the last page', async () => {
  const cursor = { pk: owner, sk: 'MEMORY#work#stale' };
  let ready = false;
  const indexed = [];
  const store = storeWith((name, input) => {
    if (name === 'QueryCommand') {
      assert.equal(input.ConsistentRead, true);
      assert.deepEqual(input.ExpressionAttributeValues, { ':pk': owner, ':prefix': 'MEMORY#work#' });
      if (input.ExclusiveStartKey) {
        assert.deepEqual(input.ExclusiveStartKey, cursor);
        return { Items: [{ id: 'tail', body: 'I prefer dark mode.' }] };
      }
      return { Items: [memory, { id: 'skip', body: 'Some other note.' }, { id: 'stale', body: city }], LastEvaluatedKey: cursor };
    }
    if (name === 'TransactWriteCommand') {
      const check = input.TransactItems.find(op => op.ConditionCheck).ConditionCheck;
      const row = input.TransactItems.find(op => op.Put).Put.Item;
      assert.deepEqual(check.Key, { pk: owner, sk: 'MEMORY#work#' + row.id });
      assert.equal(check.ConditionExpression, '#body = :body');
      assert.equal(check.ExpressionAttributeNames['#body'], 'body');
      assert.equal(check.ExpressionAttributeValues[':body'], row.body);
      if (row.id === 'stale') {
        throw Object.assign(new Error('Concurrent write removed or replaced the note'), {
          name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
        });
      }
      indexed.push(row.sk);
      return {};
    }
    assert.equal(name, 'UpdateCommand');
    assert.deepEqual(input.Key, { pk: owner, sk: 'PROFILE#work' });
    ready = true;
    return {};
  });
  const first = await store.backfillCaptureIndex(profile);
  assert.deepEqual(first, { examined: 3, indexed: 1, next: 'stale' });
  assert.equal(ready, false);
  assert.deepEqual(await store.backfillCaptureIndex(profile, first.next), { examined: 1, indexed: 1, next: null });
  assert.equal(ready, true);
  assert.deepEqual(indexed, [cityKey, 'CAPTURE#work#color-scheme#tail']);
});

test('a new profile starts with a ready subject index', async () => {
  let created;
  const store = storeWith((name, input) => {
    assert.equal(name, 'TransactWriteCommand');
    created = input.TransactItems.find(op => op.Put.Item.sk.startsWith('PROFILE#')).Put.Item;
    return {};
  });
  const result = await store.createProfile('owner', 'Research', 1);
  assert.equal(created.id, result.id);
  assert.equal(created.captureIndexVersion, 1);
});
