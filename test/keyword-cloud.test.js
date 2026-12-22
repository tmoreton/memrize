import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, QueryCommand, SearchVectorsCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoStore } from '../src/dynamo-store.js';
import { listProjects, projectBrief } from '../src/projects.js';
import { projectPage } from '../src/project-membership.js';
import { changeGraph, getContext, searchNotes } from '../src/memory-graph.js';

// MEMRIZE_FILES_EMULATOR=http://127.0.0.1:5000 node --test test/keyword-cloud.test.js
const endpoint = process.env.MEMRIZE_FILES_EMULATOR;
async function fixture(t) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({
    region: 'us-east-1', endpoint, maxAttempts: 1,
    credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' },
  }));
  const table = 'memrize-local-' + randomUUID();
  await db.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })) }));
  t.after(async () => {
    await db.send(new DeleteTableCommand({ TableName: table }));
    db.destroy();
  });
  return { db, table };
}

test('hosted membership uses both indexes, validates lifetimes and restores the scoped briefing from current rows',
  { skip: !endpoint, timeout: 30_000 }, async t => {
    const { db, table } = await fixture(t);
    const store = new DynamoStore(db, table, randomUUID(), async text => /overcharge|invoices/iu.test(text) ? [1, 0] : [0, 1]);
    const now = Date.now();
    const { id } = await store.createProfile(store.userId, 'Projects', now);
    const save = (title, body) => store.createMemory(id, { title, body, kind: 'Fact' }, 'user', 'QA', now);
    const project = await save('Project · Harbor', 'Aliases · Bay ·\nPayments');
    const projectId = project.id;
    const change = (from, action) => changeGraph(store, id, from, { action, type: 'part_of', from, to: projectId });
    for (let i = 0; i < 25; i++) assert.ok((await change((await save('Window ' + i, 'Tuesday')).id, 'link')).ok);
    const item = await save('Decision · Retries', 'Duplicate invoices blocked');
    await save('Unrelated', 'Duplicate invoices outside the project');
    assert.ok((await change(item.id, 'link')).ok);
    const entry = (await listProjects(store, id)).projects[0];
    assert.equal(entry.count, 26);
    assert.deepEqual(entry.aliases, ['Bay']);
    assert.equal((await getContext(store, id, { projectName: 'Bay' })).projectId, projectId);
    const parents = async () => (await projectPage(store, id, { items: [{ id: item.id }] }, { parentsOnly: true })).items[0].links;
    assert.equal((await parents())[0].to, projectId);
    const query = 'How did the overcharge happen?';
    assert.deepEqual((await searchNotes(store, id, { projectId, query, limit: 2 })).results.map(row => row.id), [item.id]);
    const brief = await projectBrief(store, id, { projectId });
    assert.equal(brief.decisions[0].id, item.id);
    assert.ok((await change(item.id, 'unlink')).ok);
    assert.equal(await parents(), undefined);
    assert.equal((await projectBrief(store, id, { projectId })).count, 25);
    assert.deepEqual((await searchNotes(store, id, { projectId, query, limit: 2 })).results, []);
  });

test('hosted session prompts recheck project membership and current values between switches',
  { skip: !endpoint, timeout: 30_000 }, async t => {
    const { db, table } = await fixture(t);
    const store = new DynamoStore(db, table, randomUUID(), async () => [0, 1]);
    const now = Date.now();
    const { id } = await store.createProfile(store.userId, 'Projects', now);
    const save = (title, body) => store.createMemory(id, { title, body, kind: 'Fact' }, 'user', 'QA', now);
    const { id: first } = await save('Project · River', 'Navigation');
    const { id: second } = await save('Project · Coast', 'Weather');
    const port = await save('Shipping port', 'Dover');
    const other = await save('Shipping port', 'Calais');
    async function membership(from, to, action = 'link') {
      assert.ok((await changeGraph(store, id, from, { action, type: 'part_of', from, to })).ok);
    }
    await membership(port.id, first);
    await membership(other.id, second);
    const session = { first, recent: [second, first], active: true };
    const read = async query => (await getContext(store, id, { project: true, forPrompt: true, limit: 3,
      query, session })).results.map(row => row.body);
    assert.deepEqual(await read('What is the shipping port for River?'), ['Dover']);
    assert.deepEqual(await read('And its shipping port?'), ['Calais']);
    await store.editMemory(id, port.id, { body: 'Hull', version: 1 }, now + 1, 'QA');
    assert.deepEqual(await read('What is the shipping port for the first project?'), ['Hull']);
    await membership(port.id, first, 'unlink');
    assert.deepEqual(await read('What is the shipping port for the first project?'), []);
  });

test('hosted keyword recall reaches beyond 100 vector hits and refreshes after another writer edits or deletes',
  { skip: !endpoint, timeout: 30_000 }, async t => {
    const { db, table } = await fixture(t);

    // Keep writes out of the recent-note window and embeddings orthogonal to the query.
    const then = Date.now() - 600_000;
    const writer = new DynamoStore(db, table, randomUUID(), async () => [0, 1]);
    const { id: profile } = await writer.createProfile(writer.userId, 'Projects', then);
    const notes = Array.from({ length: 125 }, (_, i) => ({
      title: 'Memo ' + i, kind: 'Fact', body: i === 124 ? 'The codename is kestrel.' : 'Routine minutes.',
    }));
    for (let i = 0; i < notes.length; i += 25) {
      assert.equal(await writer.importMemories(profile, notes.slice(i, i + 25), false, 'Owner', then), 25);
    }
    const ids = await writer.importMapping(profile, notes);
    assert.equal(new Set(ids).size, notes.length);
    const target = ids.at(-1);
    const prefix = 'MEMORY#' + profile + '#';
    const hits = ids.slice(0, 100).map(id => ({ Item: writer.key(prefix + id) }));
    let indexReads = 0, vectorSearches = 0;
    const fetched = new Set();
    const reader = new DynamoStore({ async send(command) {
      if (command instanceof SearchVectorsCommand) {
        vectorSearches++;
        return { SearchResults: hits };
      }
      if (command instanceof QueryCommand) {
        assert.notEqual(command.input.ExpressionAttributeValues[':prefix'], prefix, 'unexpected full text fallback');
        if (command.input.ProjectionExpression?.includes('kw1')) indexReads++;
      }
      if (command instanceof BatchGetCommand) {
        for (const { sk } of command.input.RequestItems[table].Keys) fetched.add(sk);
      }
      return db.send(command);
    } }, table, writer.userId, async () => [1, 0]);
    const search = async (query, expected, reads) => {
      fetched.clear();
      const { items } = await reader.listMemories(profile, { query, offset: 0, limit: 10 });
      assert.deepEqual(items.map(item => item.id), expected);
      assert.equal(indexReads, reads);
      assert.equal(fetched.size, hits.length + expected.length);
      assert.equal(fetched.has(prefix + target), expected.includes(target));
    };
    await search('kestrel', [target], 1);
    await search('heron', [], 1);
    const edited = await writer.editMemory(profile, target, { body: 'The codename is heron.', version: 1 }, then + 1, 'Owner');
    assert.equal(edited.version, 2);
    await search('heron', [target], 2);
    await search('kestrel', [], 2);
    assert.equal(await writer.deleteMemory(profile, target), true);
    await search('heron', [], 3);
    assert.equal(vectorSearches, 5);
  });
