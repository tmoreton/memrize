import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamoStore } from '../src/dynamo-store.js';
import { listVectorMemories, timelineItem } from '../src/vector-memory.js';
import { rankMemories, searchTerms } from '../src/workspace-records.js';

// Track the difference between reading timeline references, reading selected
// notes and walking the entire MEMORY# partition.
function fixture(count = 1000) {
  const rows = new Map();
  const stats = { pages: 0, notes: 0, fallback: 0, revision: 'v1' };
  const client = { async send({ input, constructor: { name } }) {
    if (name === 'SearchVectorsCommand') {
      return { SearchResults: [...rows.values()].slice(0, 100).map(({ pk, sk }) => ({ Item: { pk, sk } })) };
    }
    if (name === 'GetCommand') {
      assert.ok(input.ConsistentRead && input.Key.sk.startsWith('KEYWORD_REV#'));
      return { Item: { revision: stats.revision } };
    }
    if (name === 'BatchGetCommand') {
      const request = input.RequestItems.qa;
      assert.ok(request.ConsistentRead && request.Keys.length <= 25 && !request.ProjectionExpression.includes('history'));
      stats.notes += request.Keys.length;
      return { Responses: { qa: request.Keys.map(k => rows.get(k.sk)).filter(Boolean) } };
    }
    assert.equal(name, 'QueryCommand');
    const { ':start': recent, ':prefix': prefix, ':pk': pk } = input.ExpressionAttributeValues;
    if (recent) return {};
    if (prefix.startsWith('MEMORY#')) {
      stats.fallback++;
      return { Items: [...rows.values()] };
    }
    assert.equal(input.ProjectionExpression, 'pk, sk, memoryKey, kw1');
    assert.ok(input.ConsistentRead);
    stats.pages++;
    const start = input.ExclusiveStartKey?.offset ?? 0;
    const page = [...rows.values()].slice(start, start + 500);
    const Items = page.map(row => {
      const ref = timelineItem(pk, 'work', row);
      if (row.legacy) delete ref.kw1;
      return ref;
    });
    if (stats.race) stats.revision += 'x';
    if (stats.missing && !start) Items.shift();
    Items.push({ ...Items[0], pk: 'USER#other', memoryKey: 'MEMORY#work#foreign' },
      { ...Items[0], memoryKey: 'MEMORY#private#secret' });
    return { Items, LastEvaluatedKey: start + page.length < rows.size ? { offset: start + page.length } : undefined };
  } };
  const store = new DynamoStore(client, 'qa', 'owner', async () => [1, 0]);
  function note(i, title = 'Log ' + i, body = 'Routine maintenance') {
    const row = { ...store.key('MEMORY#work#' + i), id: String(i), title, body, kind: 'Fact', updatedAt: i,
      version: 1, embedding: [0, 1] };
    rows.set(row.sk, row);
    return row;
  }
  for (let i = 1; i <= count; i++) note(i);
  const search = async (query, options = {}) =>
    (await listVectorMemories(store, 'work', { query, offset: 0, limit: 20, ...options })).rows.map(r => r.id);
  return { rows, stats, search, note, store };
}

test('saturated search reads compact pages once and reloads only candidates, including current status', async () => {
  const { search, stats, note } = fixture();
  const row = note(1000, 'Orchard window');
  assert.deepEqual(await search('orchard window'), ['1000']);
  assert.equal(stats.pages, 2);
  assert.equal(stats.notes, 101);
  row.status = 'superseded';
  assert.deepEqual(await search('orchard window'), []);
  assert.deepEqual(await search('history of Orchard window'), ['1000']);
  assert.deepEqual(await search('Orchard window', { kind: 'Workflow' }), []);
  assert.equal(stats.pages, 2);
  assert.equal(stats.notes, 404);
  assert.equal(stats.fallback, 0);
});

test('legacy and new notes match the text ranker on aliases, prefixes, exact titles and accents without vectors', async () => {
  const { store, rows, note, search, stats } = fixture(0);
  store.embed = async () => undefined;
  note(1, 'Café', 'Two developers sign off on software releases').legacy = true;
  note(2, 'Repositories', 'Install dependencies using pnpm');
  note(3, 'Kittens', 'The feline is called Sophie').legacy = true;
  note(4, 'Dark theme', 'My editor is VS Code');
  note(5, 'Orchards', 'Autumn schedule');
  note(6, '京都', '旅行日記');
  for (const query of ['cafe', 'approve', 'deployment', 'repo', 'package manager', 'cat name', 'dark mode',
    'or', 'o', 'orchard', '京都', '旅行', 'install dependencies', 'orchard autumn afternoon', 'absent']) {
    const expected = rankMemories([...rows.values()], searchTerms(query), query).map(row => row.id);
    assert.deepEqual(await search(query), expected, query);
  }
  assert.equal(stats.pages, 1);
  assert.equal(stats.fallback, 0);
});

test('cold cache rebuilds are scoped by client, table, owner and profile, including legacy tables without markers', async () => {
  const { store, note, stats } = fixture(1);
  stats.revision = undefined;
  note(1, 'Orchard');
  const lookup = async (s, profile) => s.keywordMatches(profile, 'orchard', ['orchard'], new Map());
  assert.equal((await lookup(store, 'work')).size, 1);
  assert.equal((await lookup(new DynamoStore(store.client, 'qa', 'owner'), 'work')).size, 1);
  assert.equal(stats.pages, 1);
  await lookup(new DynamoStore(store.client, 'qa', 'other'), 'work');
  await lookup(new DynamoStore(store.client, 'other', 'owner'), 'work');
  assert.equal(await lookup(store, 'personal'), null);
  assert.equal(stats.pages, 4);
});

test('concurrent changes and incomplete timelines fall back without caching a miss', async () => {
  const { stats, search, note } = fixture(101);
  note(101, 'Cranberry');
  stats.race = true;
  assert.deepEqual(await search('cranberry'), ['101']);
  stats.race = false;
  stats.missing = true;
  assert.deepEqual(await search('cranberry'), ['101']);
  stats.missing = false;
  assert.deepEqual(await search('cranberry'), ['101']);
  assert.equal(stats.fallback, 2);
  assert.equal(stats.pages, 3);
});

test('a profile larger than the cache budget still recalls matches across chunk boundaries', async () => {
  const { note, stats, search } = fixture(0);
  const text = Array.from({ length: 400 }, (_, i) => (i + 1000).toString(36)).join(' ');
  for (let i = 1; i <= 600; i++) note(i, i === 115 || i === 600 ? 'Peach pie' : 'Fruit', text);
  assert.deepEqual(await search('peach pie'), ['600', '115']);
  assert.deepEqual(await search('peach pie'), ['600', '115']);
  assert.equal(stats.pages, 4);
  assert.equal(stats.fallback, 0);
});

test('retry a shared marker conflict without repeating embeddings or overriding conditional failures', async () => {
  let embeds = 0, calls = 0, prior;
  const client = { async send(command) {
    const writes = command.input.TransactItems;
    const markers = writes.filter(w => w.Put?.Item.sk.startsWith('KEYWORD_REV#'));
    assert.equal(markers.length, 1);
    if (++calls === 2) return assert.deepEqual(writes, prior);
    prior = writes;
    throw Object.assign(new Error(), { name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: calls === 1 ? 'TransactionConflict' : 'ConditionalCheckFailed' }] });
  } };
  const store = new DynamoStore(client, 'qa', 'owner', async () => { embeds++; return [1]; });
  const writes = [1, 2].map(id => store.put('MEMORY#work#' + id, { id, title: 'Memo', body: 'Brief', updatedAt: id }));
  assert.equal(await store.transact(writes), true);
  assert.equal(embeds, 2);
  assert.equal(await store.transact(writes), false);
  assert.equal(calls, 3);
});
