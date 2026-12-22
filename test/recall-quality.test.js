import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamoStore } from '../src/dynamo-store.js';
import { listVectorMemories, timelineItem } from '../src/vector-memory.js';
import { rankMemories, searchTerms, summarizeMemory } from '../src/workspace-records.js';

const pk = 'USER#test';
const note = (id, title, cosine, fields = {}) => ({
  id, pk, sk: 'MEMORY#work#' + id, title, body: 'Fixture', kind: 'Fact', updatedAt: 1,
  embedding: [cosine, Math.sqrt(1 - cosine ** 2)], ...fields,
});

// Respect TopK, return only projected keys, and vary the order on batch reads.
function hosted(index, recent = []) {
  const database = new Map([...index, ...recent].map(row => [row.sk, row]));
  const reads = [];
  const store = { pk, table: 'qa', key: sk => ({ pk, sk }), embed: async () => [1, 0], client: {
    async send(cmd) {
      switch (cmd.constructor.name) {
        case 'SearchVectorsCommand':
          return { SearchResults: index.slice(0, cmd.input.TopK).map(({ pk, sk }) => ({ Item: { pk, sk } })) };
        case 'QueryCommand':
          return { Items: recent.map(row => timelineItem(pk, 'work', row)) };
        case 'BatchGetCommand': {
          const keys = cmd.input.RequestItems.qa.Keys;
          reads.push(keys.length);
          return { Responses: { qa: keys.map(({ sk }) => database.get(sk)).filter(Boolean).reverse() } };
        }
        default: throw new Error('Unexpected command');
      }
    },
  } };
  const search = (query, options) => listVectorMemories(store, 'work', { query, offset: 0, limit: 3, ...options });
  return { reads, search, client: store.client };
}

test('hosted search widens the candidate pool, filters weak hits and keeps strong paraphrases', async () => {
  const others = Array.from({ length: 32 }, (_, i) => note(String(i), 'Unrelated', 0.1));
  const exact = note('exact', 'Atlas release window', 0.01);
  const paraphrase = note('semantic', 'Launch schedule', 0.79);
  const { search, reads } = hosted([paraphrase, ...others.slice(0, 7), exact, ...others.slice(7)]);
  const first = await search('Atlas release window');
  assert.deepEqual(first.rows.map(row => row.id), ['exact', 'semantic']);
  assert.deepEqual(reads, [25, 9]);
  assert.equal(first.nextOffset, null);
});

test('hosted dashboard searches can include confirmed edges without disclosing graph revisions', async () => {
  const edge = { from: 'a', to: 'b', type: 'part_of' };
  const match = note('a', 'Atlas', 0.7, { status: 'pinned', links: [edge], graphVersion: 3 });
  const { client } = hosted([match], [match]);
  const store = new DynamoStore(client, 'qa', 'test', async () => [1, 0]);
  for (const query of ['Atlas', '']) {
    const options = { query, offset: 0, limit: 5, includeEditor: true };
    const normal = (await store.listMemories('work', options)).items[0];
    assert.ok(!('links' in normal || 'graphVersion' in normal));
    const graph = (await store.listMemories('work', { ...options, includeLinks: true })).items[0];
    assert.deepEqual(graph, { ...normal, links: [edge] });
  }
});

test('a window of weak matches cannot hide an exact match or end pagination early', async () => {
  const misses = Array.from({ length: 25 }, (_, i) => note(String(i), 'Other', 0.09));
  const exact = note('exact', 'Atlas release window', 0.08);
  const { search } = hosted([...misses, exact]);
  assert.deepEqual((await search('Atlas release window')).rows, [exact]);
  const { search: paged } = hosted([note('first', 'Atlas release window', 0.7), ...misses, exact]);
  const first = await paged('Atlas release window', { limit: 1 });
  assert.equal(first.nextOffset, 1);
  assert.deepEqual((await paged('Atlas release window', { limit: 1, offset: first.nextOffset })).rows, [exact]);
});

test('unrelated pinned and fresh notes never fill empty results during index lag', async () => {
  const cat = note('cat', 'Cat', 0, { status: 'pinned', updatedAt: Date.now() });
  const { search } = hosted([note('dog', 'Dog', 0.03)], [cat]);
  assert.deepEqual((await search('lunar telescope')).rows, []);
  assert.deepEqual((await search('cat')).rows, [cat]);
  assert.deepEqual((await search('cat', { kind: 'Workflow' })).rows, []);
});

test('semantic recall separates paraphrases from adjacent topics with little keyword overlap', async () => {
  const release = score => note('release', 'Release window', score, { body: 'Our release window is Tuesday at 10 am.' });
  assert.equal((await hosted([release(0.438)]).search('When is rollout scheduled?')).rows[0]?.id, 'release');
  assert.deepEqual((await hosted([release(0.411)]).search('When will the new album drop?')).rows, []);
  const site = note('site', 'Personal website', 0.404, { body: 'The repository is on GitHub.' });
  assert.deepEqual((await hosted([site]).search('Where is the mobile repo?')).rows, []);
});

test('whole identifiers beat similar ticket numbers even when vectors favor the other note', async () => {
  const exact = note('exact', 'Queue incident', 0.03, { body: 'See OPS-451 for the retry change.' });
  const nearby = note('nearby', 'OPS-4510', 0.91);
  const { search } = hosted([nearby, exact]);
  assert.deepEqual((await search('OPS-451')).rows, [exact]);
  assert.deepEqual((await search('OPS-452')).rows, []);
  assert.deepEqual((await search('OPS-4510')).rows, [nearby]);
});

test('naming a guide in a longer question beats a similar note about the same project', async () => {
  const guide = note('guide', 'Orchard welcome guide', 0.3, { body: 'Use a calm, practical tone.' });
  const website = note('site', 'Orchard website voice', 0.5, { body: 'Use the welcome guide tone.' });
  const { search } = hosted([website, guide]);
  const result = await search('According to the saved Orchard welcome guide, what tone should I use?');
  assert.equal(result.rows[0].id, guide.id);
});

test('rank only relevant graph neighbors, boost pins, flag conflicts and suppress retired facts', async () => {
  const edge = { from: 'one', to: 'two', type: 'part_of' };
  const members = [
    note('recent', 'Atlas', 0.6, { updatedAt: Date.now() }),
    note('one', 'Atlas', 0.6, { links: [edge] }), note('two', 'Atlas', 0.6, { links: [edge] }),
    note('pinned', 'Atlas', 0.6, { status: 'pinned' }),
    note('conflict', 'Atlas', 0.6, { status: 'conflicting', graphVersion: 3, links: [{ from: 'one', to: 'conflict', type: 'contradicts' }] }),
    note('archived', 'Atlas', 1, { status: 'archived' }), note('retired', 'Atlas', 1, { status: 'superseded' }),
  ];
  const local = rankMemories(members, searchTerms('Atlas'), 'Atlas');
  const result = await hosted(members).search('Atlas', { limit: 10 });
  assert.deepEqual(result.rows, local);
  assert.deepEqual(local.map(row => row.id), ['pinned', 'two', 'one', 'recent', 'conflict']);
  const conflict = summarizeMemory(local.at(-1));
  assert.equal(conflict.status, 'conflicting');
  assert.ok(!('links' in conflict || 'graphVersion' in conflict));
  const disconnected = rankMemories([members[0], members[1]], searchTerms('Atlas'), 'Atlas');
  assert.equal(disconnected[0].id, 'recent');
});

test('only explicitly historical queries include superseded decisions, even for exact titles', async () => {
  const previous = note('old', 'AgentCore', 0.01, { status: 'superseded' });
  const archived = note('unused', 'AgentCore', 1, { status: 'archived' });
  const { search } = hosted([previous, archived]);
  assert.deepEqual((await search('AgentCore')).rows, []);
  for (const query of ['Why did we move away from AgentCore?', 'Previous AgentCore', 'What replaced AgentCore?']) {
    assert.deepEqual((await search(query)).rows, [previous]);
    assert.deepEqual(rankMemories([previous, archived], searchTerms(query), query), [previous]);
  }
});

test('passive phrasing and shell history keep current recall separate from prior decisions', async () => {
  const old = note('old', 'Package manager', 1, { status: 'superseded' });
  const { search } = hosted([old]);
  assert.deepEqual((await search('What package manager is used to install dependencies?')).rows, []);
  assert.deepEqual((await search('Which shell history command do we use?')).rows, []);
  assert.ok(searchTerms('Which shell history command do we use?').includes('history'));
  assert.deepEqual((await search('What package manager did we use to have?')).rows, [old]);
  assert.deepEqual((await search('Tell me what we used to install dependencies')).rows, [old]);
});

test('hosted pagination keeps window order and does not repeat recently indexed writes', async () => {
  const index = Array.from({ length: 63 }, (_, i) => note(String(i), 'Atlas', 0.6, { updatedAt: i + 1 }));
  const fresh = index.at(-1);
  const { search } = hosted(index, [fresh]);
  const ids = [];
  let offset = 0;
  do {
    const page = await search('Atlas', { offset, limit: 16 });
    ids.push(...page.rows.map(row => row.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(ids.length, index.length);
  assert.equal(new Set(ids).size, index.length);
  assert.equal(ids[0], fresh.id);
  const retired = index.slice(0, 25).map(row => ({ ...row, status: 'archived' }));
  assert.deepEqual((await hosted([...retired, fresh]).search('Atlas')).rows, [fresh]);
});

test('hosted graph suggestions reuse the saved embedding and return only safe, same-profile snippets', async () => {
  const seed = note('seed', 'Release schedule', 0, { body: 'Ships Tuesday.' });
  const match = note('match', 'Rollout', 0.1, { body: 'Launch at noon.', status: 'pinned',
    history: [{ body: 'Past' }], autoReceipt: 'private', links: [{ from: 'match', to: 'other', type: 'related_to' }] });
  const { client } = hosted([
    seed, match, note('miss', 'Cat', 1), note('retired', 'Rollout', 0.1, { status: 'superseded' }),
    note('other', 'Rollout', 0.1, { sk: 'MEMORY#personal#other' }),
    note('outside', 'Rollout', 0.1, { pk: 'USER#another' }),
  ]);
  const store = new DynamoStore(client, 'qa', 'test', () => assert.fail('No Bedrock call expected'));
  assert.deepEqual(await store.suggestMemories('work', 'seed'), [
    { id: 'match', title: 'Rollout', kind: 'Fact', preview: 'Launch at noon.', status: 'pinned' },
  ]);
  assert.deepEqual(await store.suggestMemories('work', 'other'), []);
  assert.deepEqual(await store.suggestMemories('work', 'retired'), []);
});

test('an exact title outranks strong lexical and vector hits at positions 25, 26, 100 and beyond TopK', async () => {
  for (const position of [25, 26, 100, 101]) {
    const rows = Array.from({ length: 103 }, (_, i) => note(String(i), 'Atlas release window Q1', 0.99));
    rows[position - 1] = note('winner', 'Atlas release window', 0);
    const { search, client, reads } = hosted(rows);
    const send = client.send;
    client.send = cmd => {
      if (cmd.input.ExpressionAttributeValues?.[':prefix']) {
        assert.equal(cmd.input.ExpressionAttributeValues[':prefix'], 'MEMORY#work#');
        return cmd.input.ExclusiveStartKey ? { Items: rows.slice(100) }
          : { Items: rows.slice(0, 100), LastEvaluatedKey: { sk: rows[99].sk, pk } };
      }
      return send(cmd);
    };
    const result = await search('Atlas release window', { limit: 1 });
    assert.equal(result.rows[0].id, 'winner');
    assert.equal(result.nextOffset, 1);
    assert.notEqual((await search('Atlas release window', { offset: 1, limit: 1 })).rows[0].id, 'winner');
    assert.ok(reads.every(n => n <= 25));
  }
});

test('text fallback when embeddings are unavailable still filters owner, profile, kind and lifecycle', async () => {
  const rows = [{}, { pk: 'another' }, { sk: 'MEMORY#private#1' }, { status: 'archived' }, { kind: 'Note' }]
    .map((fields, i) => note(String(i), 'Atlas', 0, fields));
  const store = { pk, table: 'qa', embed: async () => { throw new Error('unavailable'); },
    client: { send: async () => ({ Items: rows }) } };
  const page = await listVectorMemories(store, 'work', { query: 'Atlas', kind: 'Fact', offset: 0, limit: 3 });
  assert.deepEqual(page.rows, [rows[0]]);
});

test('action questions need evidence of both the action and the subject while keywords allow completion', async () => {
  const rows = [
    note('fixture', 'Workshop lights', 0, { body: 'Mira orders workshop lights.' }),
    note('crew', 'Studio lights', 0, { body: 'Volunteers repair the studio lights.' }),
    note('gauge', 'Studio light meter', 0, { body: 'The studio light meter is on a shelf.' }),
  ];
  const { search } = hosted(rows);
  for (const [query, expected] of [
    ['Who repairs the studio lights?', ['crew']],
    ['Who repairs the workshop lights?', []],
    ['Who orders the studio lights?', []],
    ['Who meters the studio light?', []],
    ['Who orders the workshop lights?', ['fixture']],
    ['worksh lig', ['fixture']],
  ]) {
    const terms = searchTerms(query);
    assert.deepEqual(rankMemories(rows, terms, query).map(row => row.id), expected, query);
    assert.deepEqual((await search(query)).rows.map(row => row.id), expected, query);
  }
});
