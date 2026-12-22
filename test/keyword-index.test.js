import assert from 'node:assert/strict';
import test from 'node:test';
import { DynamoStore } from '../src/dynamo-store.js';
import { keywordBytes } from '../src/keyword-index.js';
import { listVectorMemories, timelineItem } from '../src/vector-memory.js';
import { Store } from '../src/store.js';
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
    assert.equal(input.ProjectionExpression, 'pk, sk, memoryKey, kw1, kwVersion');
    assert.ok(input.ConsistentRead);
    stats.pages++;
    const start = input.ExclusiveStartKey?.offset ?? 0;
    const page = [...rows.values()].slice(start, start + 500);
    const Items = page.map(row => {
      const ref = timelineItem(pk, 'work', row);
      if (row.legacy) delete ref.kw1;
      if (row.prefixOnly) {
        delete ref.kwVersion;
        ref.kw1 = keywordBytes({ title: row.title, body: 'Old prefixes' });
      }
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

test('existing hosted kw1 signatures remain readable without rewriting the index', () => {
  assert.equal(keywordBytes({ title: 'Café', body: 'Install dependencies with pnpm.' }).toString('hex'),
    'dd155eca60cc89bdc8d9a63bfe1b7fc5be92cf473acdcaaa0ccce3b65d07ecf0');
});

test('character pairs and conversational queries reach older notes beyond the vector window', async t => {
  const { note, search, stats } = fixture(100);
  const db = new Store(':memory:');
  t.after(() => db.close());
  const now = Date.now();
  db.initialInvite('query@example.test', 'invite', now, now + 60000);
  const owner = db.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work] = db.profiles(owner.id);
  const samples = [
    ['Decision', 'Beacon uses PostgreSQL for transactions.', 'Why did we choose Postgres for Beacon?'],
    ['Travel', '来週の水曜日に東京の顧客と会う', '東京 水曜日'],
    ['Meeting', '登记北京展览中心的会议时间', '北京 会议'],
    ['Conference', '내일은서울에서회의를합니다', '서울 회의'],
    ['Reference', 'The cobaltwing schedule is on hold.', 'Tell me all about cobaltwing'],
    ['Rollbacks', 'Revert the Beacon release.', 'How do we undo a failed Beacon rollout?'],
    ['Weekend', '先週の公園で桜が満開だった', '桜 満開'],
    ['Person', 'Met with Mirabelle last month.', 'User wants to know about Mirabelle — what should I know?'],
  ];
  for (const [i, [title, body]] of samples.entries()) {
    db.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'QA', now);
    note(101 + i, title, body).prefixOnly = i === 1;
  }
  for (const [i, [title, , query]] of samples.entries()) {
    assert.deepEqual(await search(query), [String(101 + i)], query);
    assert.deepEqual(db.listMemories(work.id, { query, limit: 5, offset: 0 }).items.map(m => m.title), [title]);
  }
  assert.deepEqual(await search('東京 水曜日以外'), []);
  assert.deepEqual(await search('北京 水曜日'), []);
  assert.deepEqual(await search('Why did we choose Postgres for Northwind?'), []);
  assert.equal(stats.pages, 2); // one prefix-only read and one upgrade, then reuse
  assert.equal(stats.fallback, 0);
});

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

test('an explanation beats a newer mention, and a missing attribute stays unanswered', async () => {
  const { note, search } = fixture(100);
  note(101, 'Kestrel storage', 'Kestrel uses SQLite because the demo must run offline.');
  note(102, 'Kestrel tests', 'Test the offline demo for Kestrel before publishing.');
  assert.equal((await search('Why can the Kestrel demo work without a network?'))[0], '101');
  assert.deepEqual(await search('What is the timeout for the Kestrel demo tests?'), []);
  assert.deepEqual(await search('Where are the Oriole demo tests?'), []);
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

test('paraphrases preserve the subject in SQLite and beyond the hosted vector window', async t => {
  const local = new Store(':memory:');
  t.after(() => local.close());
  const now = Date.now();
  local.initialInvite('qa@example.test', 'invite', now, now + 60000);
  const owner = local.acceptInvite('invite', 'hash', 'session', now, now + 60000);
  const [work, personal] = local.profiles(owner.id);
  const { note, search, stats } = fixture(100);
  const samples = [
    ['Terminal display', 'Set the terminal to dark mode.'],
    ['Terminal shortcuts', 'Use command K to clear the terminal.'],
    ['Bulletin audience', 'Send it to all staff.'],
    ['Bulletin voice', 'Use an informal tone.'],
    ['Volunteer onboarding', 'Talk to Erin.'],
    ['Volunteer schedule', 'Ask Jo about the next shift.'],
    ['Audit backups', 'Retention is six months.'],
    ['Audit snapshots', 'Review the storage bucket configuration.'],
    ['Receipts', 'Keep receipts in the blue folder.'],
    ['Release notes', 'These are written for first-time contributors.'],
    ['Review workflow', 'Mary reads invoices.'],
    ['Scans', 'Keep scans for 90 days.'],
    ['Camp brochure', 'The brochure is for new campers.'],
    ['Atlas terminal shortcuts', 'Press F1 to open help.'],
    ['Garden catalog', 'Send each edition on Mondays.'],
    ['Travel guide editor', 'Rae is responsible for revisions.'],
    ['School photos', 'Save school photos in the class album.'],
    ['School announcements', 'The principal approves announcements.'],
    ['Production deployments', 'The deployment office is upstairs.'],
  ];
  for (const [i, [title, body]] of samples.entries()) {
    local.createMemory(work.id, { title, body, kind: 'Fact' }, 'user', 'QA', now + i);
    note(i + 101, title, body).legacy = i % 2 === 0;
  }
  const queries = [
    ['Which theme does the terminal use?', 101],
    ['Who reads the bulletin?', 103],
    ['Who is the bulletin written for?', 103],
    ['Who helps new volunteers get started?', 105],
    ['How long are audit snapshots retained?', 107],
    ['What is the audit snapshot retention period?', 107],
    ['Audit snapshots', 108],
    ['Who reads the release notes?', 110],
    ['Who reads invoices?', 111],
    ['How long should we keep scans?', 112],
    ['Who is the brochure for?', 113],
    ['Who are the target readers of the release notes?', 110],
    ['Who gets new volunteers started?', 105],
    ['Who edits the travel guide?', 116],
    ['Where do we store school photos?', 117],
    ['Which theme does the Atlas terminal use?'],
    ['Atlas terminal light mode'],
    ['Who edits the garden catalog?'],
    ['Where do we store vacation photos?'],
    ['Where do we store school announcements?'],
    ['Who signs off on production deployments?'],
    ['Who approves production deployments?'],
    ['Which theme does the calendar use?'],
    ['Which terminal plugin do we use?'],
    ['Who helps new drivers get started?'],
    ['How long do we keep payroll snapshots?'],
    ['How long do we keep receipts?'],
    ['Who reads the release bulletin?'],
    ['Terminal light mode'],
  ];
  for (const [query, id] of queries) {
    const options = { query, limit: 5, offset: 0 };
    assert.equal(local.listMemories(work.id, options).items[0]?.title, samples[id - 101]?.[0], query);
    assert.deepEqual(local.listMemories(personal.id, options).items, []);
    assert.equal((await search(query))[0], id?.toString(), query);
  }
  assert.deepEqual(await search('How long do we keep audit snapshots?'), ['107']);
  assert.equal(stats.fallback, 0);
  assert.equal(stats.pages, 1);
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
