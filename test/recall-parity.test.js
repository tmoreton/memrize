import assert from 'node:assert/strict';
import test from 'node:test';
import { recallNotes, recallQuestions } from '../scripts/recall-examples.mjs';
import { Store } from '../src/store.js';
import { listVectorMemories } from '../src/vector-memory.js';

test('local and hosted search rank the same literal and paraphrased memories first', async t => {
  const local = new Store(':memory:');
  t.after(() => local.close());
  const now = Date.now();
  local.initialInvite('recall@example.test', 'invite', now, now + 60000);
  const owner = local.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work, personal] = local.profiles(owner.id);
  const pk = 'USER#' + owner.id;
  const notes = recallNotes.map(([title, body], index) => {
    const record = local.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'QA', now + index);
    return { ...record, pk, sk: 'MEMORY#' + work.id + '#' + record.id, embedding: [1] };
  });
  // Supply the same candidates in reverse order to exercise the hosted reranker independently of Titan.
  const hosted = { pk, table: 'qa', key: sk => ({ pk, sk }), embed: async () => [1], client: {
    async send(command) {
      switch (command.constructor.name) {
        case 'SearchVectorsCommand': return { SearchResults: notes.toReversed().map(Item => ({ Item })) };
        case 'QueryCommand': return {};
        case 'BatchGetCommand': return { Responses: { qa: notes.toReversed() } };
        default: throw new Error('Unexpected command');
      }
    },
  } };
  for (const [query, expected] of recallQuestions) {
    const options = { query, offset: 0, limit: 10 };
    assert.equal(local.listMemories(work.id, options).items[0]?.title, expected, query);
    assert.equal((await listVectorMemories(hosted, work.id, options)).rows[0]?.title, expected, query);
    assert.deepEqual(local.listMemories(personal.id, options).items, []);
  }
  const search = query => local.listMemories(work.id, { query, offset: 0, limit: 10 }).items.map(row => row.title);
  assert.deepEqual(search('cat'), ['Cat']);
  assert.deepEqual(search('lunar telescope'), []);
  assert.deepEqual(search('Use memrize.ai to find a lunar telescope'), []);
  assert.equal(search('Orchard welcome guide')[0], 'Orchard welcome guide');
  assert.deepEqual(search('Which lunar telescope did we choose? Look up the saved decision in memrize.ai.'), []);
  assert.deepEqual(search('Using this project’s memrize.ai connection, which lunar telescope did we choose?'), []);
  local.createMemory(work.id, { title: 'Another editor', body: 'I use dark mode.', kind: 'Fact' }, 'user', 'QA', now - 1000);
  assert.deepEqual(search('dark mode'), ['Another editor', 'Editor']);
});
