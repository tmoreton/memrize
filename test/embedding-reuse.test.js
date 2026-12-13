import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DynamoStore } from '../src/dynamo-store.js';
import { timelineItem } from '../src/vector-memory.js';
import { searchWorkspace } from '../src/workspace-search.js';

function workspace(embed) {
  const profile = { id: randomUUID(), name: 'Work' };
  const id = randomUUID(), updatedAt = Date.now();
  const note = { pk: 'USER#test', sk: 'MEMORY#' + profile.id + '#' + id, id, version: 1, updatedAt,
    title: 'Expenses', body: 'Written authorization is required.', kind: 'Fact', embedding: [1, 0] };
  const file = { id: randomUUID(), name: 'policy.md', version: 1, updatedAt };
  const client = { async send(command) {
    switch (command.constructor.name) {
      case 'SearchVectorsCommand': return { SearchResults: [{ Item: note }] };
      case 'QueryCommand': return { Items: [timelineItem(note.pk, profile.id, note)] };
      case 'BatchGetCommand': return { Responses: { qa: [note] } };
      default: assert.fail('Unexpected ' + command.constructor.name);
    }
  } };
  const store = new DynamoStore(client, 'qa', 'test', embed);
  store.fileStorage = {};
  store.read = async () => null;
  store.readPrefix = async prefix => {
    if (prefix === 'LIBRARY#' + profile.id + '#file#') return [file];
    if (prefix === 'LIBRARY#' + profile.id + '#index#') return [{
      ...file, chunks: [{ text: 'Get authorization first.', location: 'Line 1', vector: [1, 0] }],
    }];
    return [];
  };
  return async query => {
    const { results } = await searchWorkspace(store, profile, { query, limit: 5 });
    assert.deepEqual(results.map(hit => hit.id).sort(), [note.id, file.id].sort());
    assert.equal(results.find(hit => hit.kind === 'File').location, 'Line 1');
  };
}

test('semantic workspace search shares one embedding across memories and files per request', async () => {
  const calls = [];
  const search = workspace(async query => {
    calls.push(query);
    return [1, 0];
  });
  await search('reimbursement');
  assert.deepEqual(calls, ['reimbursement']);
  await search('reimbursement');
  assert.deepEqual(calls, ['reimbursement', 'reimbursement']);
});

test('a failed workspace embedding falls back to text in both memories and files without retrying', async () => {
  const calls = [];
  const search = workspace(query => {
    calls.push(query);
    throw new Error('unavailable');
  });
  await search('authorization');
  assert.deepEqual(calls, ['authorization']);
});
