import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { BatchGetCommand, QueryCommand, SearchVectorsCommand } from '@aws-sdk/lib-dynamodb';
import { setTimeout as delay } from 'node:timers/promises';
import { rankMemories, searchTerms } from './workspace-records.js';

export const modelId = 'amazon.titan-embed-text-v2:0';
export const dimensions = 256;
export const indexName = 'ProfileMemoryVector';
const recentLimit = 32;

export function embeddings(client = new BedrockRuntimeClient({})) {
  return async text => {
    const response = await client.send(new InvokeModelCommand({ modelId, contentType: 'application/json',
      accept: 'application/json', body: JSON.stringify({ inputText: text, dimensions, normalize: true }) }));
    const { embedding } = JSON.parse(new TextDecoder().decode(response.body));
    if (embedding?.length !== dimensions || !embedding.every(Number.isFinite)) throw new Error('Invalid embedding from Bedrock.');
    return embedding;
  };
}

export function timelineKey(profile, row) {
  return 'TIMELINE#' + profile + '#' + String(row.updatedAt).padStart(15, '0') + '#' + row.id;
}

export function timelineItem(pk, profile, row) {
  return { pk, sk: timelineKey(profile, row), memoryKey: 'MEMORY#' + profile + '#' + row.id,
    kind: row.kind, version: row.version };
}

async function loadRows(store, profile, keys) {
  const prefix = 'MEMORY#' + profile + '#';
  const unique = [...new Set(keys.filter(sk => typeof sk === 'string' && sk.startsWith(prefix)))];
  const rows = new Map();
  for (let start = 0; start < unique.length; start += 100) {
    let pending = { [store.table]: { Keys: unique.slice(start, start + 100).map(sk => store.key(sk)), ConsistentRead: true } };
    for (let attempt = 0; pending[store.table]?.Keys?.length; attempt++) {
      if (attempt === 6) throw new Error('DynamoDB could not read the memory page.');
      if (attempt) await delay(25 * 2 ** attempt);
      const result = await store.client.send(new BatchGetCommand({ RequestItems: pending }));
      for (const row of result.Responses?.[store.table] ?? []) {
        if (row.pk === store.pk && row.sk.startsWith(prefix)) rows.set(row.sk, row);
      }
      pending = result.UnprocessedKeys ?? {};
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

export async function listVectorMemories(store, profile, { query, kind, offset, limit }) {
  if (!query) {
    const refs = await timeline(store, profile, kind, offset, limit + 1);
    const rows = await loadRows(store, profile, refs.map(ref => ref.memoryKey));
    return { rows: refs.slice(0, limit).map(ref => rows.get(ref.memoryKey)).filter(Boolean),
      nextOffset: refs.length > limit ? offset + limit : null };
  }
  const vector = await store.embed(query);
  const [hits, recent] = await Promise.all([
    store.client.send(new SearchVectorsCommand({ TableName: store.table, IndexName: indexName, SearchVector: vector,
      TopK: Math.min(100, offset + limit + 1), SearchConditionExpression: '#scope = :scope' + (kind ? ' AND #kind = :kind' : ''),
      ExpressionAttributeNames: { '#scope': 'memoryScope', ...(kind && { '#kind': 'kind' }) },
      ExpressionAttributeValues: { ':scope': store.pk + '#' + profile, ...(kind && { ':kind': kind }) } })),
    timeline(store, profile, kind, 0, recentLimit, Date.now() - 60000),
  ]);
  const hitsKeys = (hits.SearchResults ?? []).map(hit => hit.Item).filter(item => item?.pk === store.pk).map(item => item.sk);
  const rows = await loadRows(store, profile, [...hitsKeys, ...recent.map(ref => ref.memoryKey)]);
  const candidates = [...rows.values()].filter(row => !kind || row.kind === kind);
  // Re-read current revisions and include recent committed writes while the vector index catches up.
  const exact = rankMemories(candidates, searchTerms(query), query);
  const similarity = row => row.embedding?.reduce((sum, n, i) => sum + n * vector[i], 0) ?? 0;
  const semantic = candidates.map(row => ({ row, score: similarity(row) })).sort((a, b) => b.score - a.score);
  const ordered = [...new Set([...exact, ...semantic.map(hit => hit.row)])];
  return { rows: ordered.slice(offset, offset + limit), nextOffset: offset + limit < ordered.length ? offset + limit : null };
}
