import { keywordBytes } from './keyword-index.js';
import { countEmbedding } from './usage.js';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { BatchGetCommand, QueryCommand, SearchVectorsCommand } from '@aws-sdk/lib-dynamodb';
import { setTimeout as delay } from 'node:timers/promises';
import { rankMemories, recallEligible, searchTerms, summarizeMemory } from './workspace-records.js';

export const modelId = 'amazon.titan-embed-text-v2:0';
export const dimensions = 256;
export const indexName = 'ProfileMemoryVector';
const recentLimit = 32;
const vectorLimit = 100;
const batchSize = 25;

// A graph walk or a search needs the current revision only. Full history for
// an edit or the history panel is read independently via DynamoStore.read().
function projection(...extra) {
  const columns = ['pk', 'sk', 'id', 'title', 'body', 'kind', 'source', 'sourceLabel', 'createdAt', 'updatedAt',
    'version', 'editor', 'autoReceipt', 'status', 'links', 'graphVersion', ...extra];
  const names = Object.fromEntries(columns.map(column => ['#' + column, column]));
  return { ProjectionExpression: Object.keys(names).join(', '), ExpressionAttributeNames: names };
}

const lifetime = { ProjectionExpression: 'pk, sk, #id, #created', ExpressionAttributeNames: { '#id': 'id', '#created': 'createdAt' } };
const currentNote = projection();
const vectorCandidate = projection('embedding');

export function embeddings(client = new BedrockRuntimeClient({})) {
  return async (text, { abortSignal } = {}) => {
    const response = await client.send(new InvokeModelCommand({ modelId, contentType: 'application/json',
      accept: 'application/json', body: JSON.stringify({ inputText: text, dimensions, normalize: true }) }), { abortSignal });
    const { embedding, inputTextTokenCount } = JSON.parse(new TextDecoder().decode(response.body));
    countEmbedding(inputTextTokenCount);
    if (embedding?.length !== dimensions || !embedding.every(Number.isFinite)) throw new Error('Invalid embedding from Bedrock.');
    return embedding;
  };
}

export function timelineKey(profile, row) {
  return 'TIMELINE#' + profile + '#' + String(row.updatedAt).padStart(15, '0') + '#' + row.id;
}

export function timelineItem(pk, profile, row) {
  return { pk, sk: timelineKey(profile, row), memoryKey: 'MEMORY#' + profile + '#' + row.id,
    kind: row.kind, version: row.version, ...(row.body != null && { kw1: keywordBytes(row), kwVersion: 2 }) };
}

export async function loadRows(store, profile, keys, { includeEmbedding = false, lifetimeOnly = false } = {}) {
  const prefix = 'MEMORY#' + profile + '#';
  const unique = [...new Set(keys.filter(sk => typeof sk === 'string' && sk.startsWith(prefix)))];
  const rows = new Map();
  const fields = lifetimeOnly ? lifetime : includeEmbedding ? vectorCandidate : currentNote;
  for (let start = 0; start < unique.length; start += batchSize) {
    let pending = unique.slice(start, start + batchSize).map(sk => store.key(sk));
    let stalls = 0;
    while (pending.length) {
      const request = { ...fields, Keys: pending, ConsistentRead: true };
      const result = await store.client.send(new BatchGetCommand({ RequestItems: { [store.table]: request } }));
      for (const row of result.Responses?.[store.table] ?? []) {
        if (row.pk === store.pk && row.sk.startsWith(prefix)) rows.set(row.sk, row);
      }
      // Large notes on the same partition can split a batch across replies.
      // Back off on stalled reads without counting partial pages as failures.
      const remaining = result.UnprocessedKeys?.[store.table]?.Keys ?? [];
      stalls = remaining.length < pending.length ? 0 : stalls + 1;
      if (stalls >= 6) throw new Error('DynamoDB could not read the memory page.');
      if (stalls) await delay(25 * 2 ** stalls);
      pending = remaining;
    }
  }
  return rows;
}

async function timeline(store, profile, kind, offset, limit, since) {
  const prefix = 'TIMELINE#' + profile + '#';
  const items = [];
  let cursor;
  do {
    const reply = await store.client.send(new QueryCommand({ TableName: store.table, ConsistentRead: true,
      ProjectionExpression: 'memoryKey',
      KeyConditionExpression: 'pk = :pk AND sk BETWEEN :start AND :end', ScanIndexForward: false,
      ExpressionAttributeValues: { ':pk': store.pk, ':start': prefix + (since ? String(since).padStart(15, '0') : ''),
        ':end': prefix + '\uffff', ...(kind && { ':kind': kind }) },
      ...(kind && { FilterExpression: '#kind = :kind', ExpressionAttributeNames: { '#kind': 'kind' } }),
      ExclusiveStartKey: cursor, Limit: Math.min(100, offset + limit - items.length) }));
    for (const item of reply.Items ?? []) {
      if (offset) offset--;
      else items.push(item);
    }
    cursor = reply.LastEvaluatedKey;
  } while (cursor && items.length < limit);
  return items;
}

export async function listVectorMemories(store, profile, { query, kind, offset, limit, embedQuery }) {
  if (!query) {
    const refs = await timeline(store, profile, kind, offset, limit + 1);
    const rows = await loadRows(store, profile, refs.map(ref => ref.memoryKey));
    return { rows: refs.slice(0, limit).map(ref => rows.get(ref.memoryKey)).filter(Boolean),
      nextOffset: refs.length > limit ? offset + limit : null };
  }
  let vector;
  try {
    vector = await (embedQuery ? embedQuery(query) : store.embed(query));
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    console.warn('Embedding unavailable. Falling back to profile text search.');
  }
  return searchRows(store, profile, { query, kind, offset, limit }, vector);
}

// Opening a saved note reuses the vector calculated when it was written.
// Suggestions also include recent notes separately in the graph service.
export async function suggestVectorMemories(store, profile, id) {
  const key = 'MEMORY#' + profile + '#' + id;
  const seed = (await loadRows(store, profile, [key], { includeEmbedding: true })).get(key);
  if (!seed?.embedding?.length || !recallEligible(seed, false)) return [];
  const query = seed.title + '\n' + seed.body;
  const { rows } = await searchRows(store, profile, { query, offset: 0, limit: 21 }, seed.embedding, false);
  return rows.filter(row => row.id !== id && recallEligible(row, false)).slice(0, 20)
    .map(({ id, title, body, kind, status }) => summarizeMemory({ id, title, body, kind, status }));
}

// TopK is a limit on the vector index, not on searchable text. If that
// limit is reached, also check current revisions outside the index results.
// Query the owner's profile partition in pages, never scan other profiles.
async function addTextMatches(store, profile, kind, terms, query, candidates) {
  const prefix = 'MEMORY#' + profile + '#';
  let cursor;
  do {
    const page = await store.client.send(new QueryCommand({
      TableName: store.table, ConsistentRead: true, ...currentNote,
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
      ExpressionAttributeValues: { ':pk': store.pk, ':prefix': prefix },
      ExclusiveStartKey: cursor,
    }));
    const rows = (page.Items ?? []).filter(row => row.pk === store.pk && row.sk?.startsWith(prefix)
      && !candidates.has(row.sk) && (!kind || row.kind === kind));
    for (const row of rankMemories(rows, terms, query)) candidates.set(row.sk, row);
    cursor = page.LastEvaluatedKey;
  } while (cursor);
}

async function searchRows(store, profile, { query, kind, offset, limit }, vector, includeRecent = true) {
  const [hits, recent] = await Promise.all([
    vector && store.client.send(new SearchVectorsCommand({ TableName: store.table, IndexName: indexName, SearchVector: vector,
      TopK: vectorLimit, SearchConditionExpression: '#scope = :scope' + (kind ? ' AND #kind = :kind' : ''),
      ExpressionAttributeNames: { '#scope': 'memoryScope', ...(kind && { '#kind': 'kind' }) },
      ExpressionAttributeValues: { ':scope': store.pk + '#' + profile, ...(kind && { ':kind': kind }) } })).catch(error => {
        if (!includeRecent || error.name === 'AbortError') throw error;
        console.warn('Vector index unavailable. Falling back to profile text search.');
        return null;
      }),
    includeRecent && vector ? timeline(store, profile, kind, 0, recentLimit, Date.now() - 60000) : [],
  ]);
  const keys = (hits?.SearchResults ?? []).filter(hit => hit.Item?.pk === store.pk).map(hit => hit.Item.sk);
  keys.push(...recent.map(ref => ref.memoryKey));
  const terms = searchTerms(query);
  // Batch limits control transport only. Rank the union once before slicing
  // so an exact title at position 26 can beat a plausible hit at position 1.
  const candidates = await loadRows(store, profile, keys, { includeEmbedding: true });
  if (includeRecent && (!hits || hits.SearchResults?.length >= vectorLimit || recent.length === recentLimit)) {
    const extra = await store.keywordMatches?.(profile, query, terms, candidates);
    if (extra) {
      const missing = [...extra].filter(key => !candidates.has(key));
      for (const [key, row] of await loadRows(store, profile, missing)) candidates.set(key, row);
    } else {
      await addTextMatches(store, profile, kind, terms, query, candidates);
    }
  }
  const similarity = row => vector ? row.embedding?.reduce((sum, n, i) => sum + n * vector[i], 0) ?? 0 : 0;
  const ordered = rankMemories([...candidates.values()].filter(row => !kind || row.kind === kind), terms, query, similarity);
  return { rows: ordered.slice(offset, offset + limit), nextOffset: offset + limit < ordered.length ? offset + limit : null };
}
