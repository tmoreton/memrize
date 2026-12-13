import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { FetchHttpHandler } from '@smithy/fetch-http-handler';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { legacyBody } from '../src/migrate-agentcore.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { dimensions, embeddings, listVectorMemories, timelineItem } from '../src/vector-memory.js';

test('migration verifies the original namespace, record ID, and title before copying text', () => {
  const ns = '/memrize/' + createHash('sha256').update(JSON.stringify(['owner', 'work'])).digest('hex') + '/';
  const row = { id: 'note', title: 'Plan', agentCoreId: 'record' };
  const record = { namespaces: [ns], memoryRecordId: 'record', metadata: { memrizeId: { stringValue: 'note' } }, content: { text: 'Plan\nReview it.' } };
  assert.equal(legacyBody('owner', 'work', row, record), 'Review it.');
  for (const patch of [{ namespaces: [] }, { memoryRecordId: 'retired' }, { metadata: {} }, { content: { text: 'Other' } }]) {
    assert.throws(() => legacyBody('owner', 'work', row, { ...record, ...patch }));
  }
});

test('an index result must match the authorized owner, profile, and a current record', async () => {
  const pk = 'USER#test', sk = 'MEMORY#work#one';
  const row = { pk, sk, id: 'one', title: 'Release', body: 'Two people approve releases.', embedding: [1], kind: 'Fact' };
  const client = { async send(cmd) {
    if (cmd.constructor.name === 'SearchVectorsCommand') {
      assert.equal(cmd.input.ExpressionAttributeValues[':scope'], pk + '#work');
      assert.equal(cmd.input.TopK, 100);
      return { SearchResults: [row, { pk: 'USER#other', sk }, { pk, sk: 'MEMORY#personal#one' },
        { pk, sk: 'MEMORY#work#deleted' }].map(Item => ({ Item })) };
    }
    if (cmd.constructor.name === 'QueryCommand') return {};
    const request = cmd.input.RequestItems.qa;
    assert.deepEqual(request.Keys.map(k => k.sk), [sk, 'MEMORY#work#deleted']);
    const projected = request.ProjectionExpression.split(/,\s*/u).map(name => request.ExpressionAttributeNames[name]);
    assert.ok(projected.includes('embedding') && !projected.includes('history'));
    return { Responses: { qa: [row] } };
  } };
  const result = await listVectorMemories(new DynamoStore(client, 'qa', 'test', async () => [1]), 'work',
    { query: 'sign off', limit: 5, offset: 0 });
  assert.deepEqual(result.rows.map(r => r.id), ['one']);
});

test('DynamoDB native vector recall, isolation, edit, history, export, deletion and revocation',
  { skip: !process.env.MEMRIZE_VECTOR_QA_TABLE }, async () => {
    const table = process.env.MEMRIZE_VECTOR_QA_TABLE;
    assert.match(table, /^memrize-vector-qa-/u);
    const config = { requestHandler: new FetchHttpHandler() };
    const db = DynamoDBDocumentClient.from(new DynamoDBClient(config));
    const embed = embeddings(new BedrockRuntimeClient(config));
    const store = new DynamoStore(db, table, randomUUID(), embed), other = new DynamoStore(db, table, randomUUID(), embed);
    const p = randomUUID(), empty = randomUUID();
    const input = { title: 'Production deployments', body: 'Two engineers must approve a production deployment.', kind: 'Workflow' };
    const memory = await store.createMemory(p, input, 'user', 'tester', Date.now() - 120000);
    const distractor = await store.createMemory(p, { title: 'Breakfast', body: 'I like blueberry oatmeal for breakfast.', kind: 'Fact' }, 'user', 'tester', Date.now() - 120000);
    const query = { query: 'Who needs to sign off before releasing software?', offset: 0, limit: 5 };
    let result, breakfast;
    for (let i = 0; i < 30; i++) {
      result = await store.listMemories(p, query);
      breakfast = await store.listMemories(p, { ...query, query: 'breakfast', kind: 'Fact' });
      if (result.items[0]?.id === memory.id && breakfast.items[0]?.id === distractor.id) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.equal(result.items[0]?.id, memory.id);
    assert.deepEqual(breakfast.items.map(m => m.id), [distractor.id]);
    for (const [s, profile] of [[other, p], [store, empty]]) assert.deepEqual((await s.listMemories(profile, query)).items, []);
    assert.deepEqual((await store.listMemories(p, { ...query, kind: 'Fact' })).items, []);
    const agent = await store.createRemoteConnection({ profileId: p, label: 'qa', permission: 'edit', authentication: 'token' }, 'fake', Date.now(), Date.now() + 60000);
    assert.ok(await store.writeRemoteMemory(agent, { ...input, body: 'Three reviewers approve changes.', version: 1 }, memory.id));
    assert.equal(await store.editMemory(p, memory.id, { ...input, version: 1 }, Date.now(), 'qa'), null);
    const listed = await store.listMemories(p, { offset: 0, limit: 1 });
    assert.equal(listed.items[0].id, memory.id);
    assert.equal(listed.nextOffset, 1);
    assert.equal((await store.listMemories(p, { offset: 1, limit: 1 })).items[0].id, distractor.id);
    assert.equal((await store.history(p, memory.id))[1].body, input.body);
    const exported = (await store.exportPage(p)).items.find(row => row.id === memory.id);
    assert.equal(exported.body, 'Three reviewers approve changes.');
    assert.equal(exported.embedding, undefined);
    const raw = (await db.send(new GetCommand({TableName: table, Key: store.key('MEMORY#' + p + '#' + memory.id)}))).Item;
    assert.equal(raw.embedding.length, dimensions);
    assert.equal(raw.agentCoreId, undefined);
    await store.revokeRemoteConnection(agent.id, Date.now());
    assert.equal(await store.writeRemoteMemory(agent, input), null);
    assert.ok(await store.deleteMemory(p, memory.id));
    assert.equal((await store.listMemories(p, query)).items.some(r => r.id === memory.id), false);
    assert.equal((await db.send(new GetCommand({TableName: table, Key: store.key(timelineItem(store.pk, p, raw).sk), ConsistentRead: true}))).Item, undefined);
  });
