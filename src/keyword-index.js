import { randomUUID } from 'node:crypto';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { infixTerm, lexicalMinimum } from './workspace-records.js';
import { keywordSignatures, signatureGroups, titleSignature } from './keyword-signatures.js';

// DynamoDB's existing kw1 timeline format keeps the low 16 bits only.
const kw1 = signature => signature & 0xffff;
export function keywordBytes(row) {
  const ids = new Set([...keywordSignatures(row)].map(kw1));
  const bytes = Buffer.alloc(ids.size * 2);
  let offset = 0;
  for (const id of ids) offset = bytes.writeUInt16LE(id, offset);
  return bytes;
}

const marker = profile => 'KEYWORD_REV#' + profile;
export function keywordRevision(table, pk, profile) {
  return { Put: { TableName: table, Item: { pk, sk: marker(profile), revision: randomUUID() } } };
}

// Only hashed prefixes and scoped primary keys can enter the cache. Never
// cache eligibility, graph state, query results, text, vectors or permissions.
const clients = new WeakMap();
const maxPostings = 150000;
const maxAge = 5 * 60000;
function save(cache, scope, entry) {
  if (!entry.size || entry.size > maxPostings) return;
  cache.delete(scope);
  let total = entry.size;
  for (const item of cache.values()) total += item.size;
  while (cache.size >= 32 || total > maxPostings) {
    const oldest = cache.keys().next().value;
    total -= cache.get(oldest).size;
    cache.delete(oldest);
  }
  cache.set(scope, entry);
}

function add(index, key, bytes) {
  for (let i = 0; i < bytes.length; i += 2) {
    const id = bytes[i] | bytes[i + 1] << 8;
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(key);
  }
}

function matches(index, query, terms) {
  const keys = new Set(index.get(kw1(titleSignature(query))));
  const counts = new Map();
  const minimum = lexicalMinimum(terms);
  for (const group of signatureGroups(terms)) {
    // Keep synonyms in the same group. Several variants of the same concept
    // must not count as evidence for multiple independent terms.
    const hits = new Set();
    for (const id of group) {
      for (const key of index.get(kw1(id)) ?? []) hits.add(key);
    }
    for (const key of hits) {
      const count = (counts.get(key) ?? 0) + 1;
      if (count >= minimum) keys.add(key);
      counts.set(key, count);
    }
  }
  return keys;
}

// A revision is shared only within a single owner/profile. It changes in
// every text transaction, including deletes, captures, imports and restores.
// On cold start read the compact timeline. Derive missing legacy signatures
// in memory, without rewriting old notes or invoking the embedding model.
export async function keywordMatches(store, profile, query, terms, loaded, load) {
  // Older timeline rows lack character pairs. Derive them only for a
  // query that needs them. A prefix-only cache cannot answer that query.
  const infix = terms.some(infixTerm);
  const scope = JSON.stringify([store.table, store.pk, profile]);
  if (!clients.has(store.client)) clients.set(store.client, new Map());
  const cache = clients.get(store.client);
  const readRevision = async () => (await store.read(marker(profile)))?.revision;
  const revision = await readRevision();
  const prior = cache.get(scope);
  if (prior && prior.revision === revision && prior.expires > Date.now() && (!infix || prior.hasPairs)) {
    return matches(prior.index, query, terms);
  }
  cache.delete(scope);

  const prefix = 'TIMELINE#' + profile + '#';
  const memory = 'MEMORY#' + profile + '#';
  const index = new Map(), selected = new Set(), legacyHits = new Map();
  const unseen = new Set(loaded.keys());
  let cursor, size = 0, spilled = false, hasPairs = true;
  function flush() {
    for (const key of matches(index, query, terms)) selected.add(key);
    index.clear();
    size = 0;
    spilled = true;
  }
  function insert(key, bytes) {
    // Very large profiles can exceed the cache budget. Finish each chunk
    // independently and retain just the matching keys for this request.
    if (size + bytes.length / 2 > maxPostings) flush();
    add(index, key, bytes);
    size += bytes.length / 2;
    unseen.delete(key);
  }
  do {
    const page = await store.client.send(new QueryCommand({
      TableName: store.table, ConsistentRead: true, ExclusiveStartKey: cursor,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': store.pk, ':prefix': prefix },
      ProjectionExpression: 'pk, sk, memoryKey, kw1, kwVersion',
    }));
    const legacy = new Set();
    for (const ref of page.Items ?? []) {
      if (ref.pk !== store.pk || !ref.sk?.startsWith(prefix) || !ref.memoryKey?.startsWith(memory)) continue;
      const bytes = ref.kw1;
      if ((infix && ref.kwVersion !== 2) || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length % 2) {
        legacy.add(ref.memoryKey);
        continue;
      }
      if (ref.kwVersion !== 2) hasPairs = false;
      insert(ref.memoryKey, bytes);
    }
    // Derive legacy entries a batch at a time. Retain only lexical hits,
    // and don't mix an interrupted rebuild into the fallback result.
    const missing = [];
    for (const key of legacy) {
      if (loaded.has(key)) insert(key, keywordBytes(loaded.get(key)));
      else missing.push(key);
    }
    for (let i = 0; i < missing.length; i += 25) {
      const rows = await load(store, profile, missing.slice(i, i + 25));
      const batch = new Map();
      for (const [key, row] of rows) {
        const bytes = keywordBytes(row);
        insert(key, bytes);
        add(batch, key, bytes);
      }
      for (const key of matches(batch, query, terms)) legacyHits.set(key, rows.get(key));
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);

  // An incomplete legacy timeline or a concurrent change must not turn
  // into a cached miss. The caller can still use its paged lexical query.
  if (!size || unseen.size || revision !== await readRevision()) return null;
  for (const [key, row] of legacyHits) loaded.set(key, row);
  if (!spilled) {
    save(cache, scope, { revision, index, size, hasPairs, expires: Date.now() + maxAge });
    return matches(index, query, terms);
  }
  flush();
  return selected;
}
