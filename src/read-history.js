import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { records } from './file-storage.js';

export function recordGraphResults(store, connection, profile, data, sample) {
  const rows = data.results ?? [...data.links, ...data.suggestions].map(item => item.memory);
  return recordResults(store, connection, profile, rows, sample, rows.some(row => row.body !== undefined));
}

// Only identifiers and revision numbers leave the response builder. A full
// note included in context is not a direct open for a recall test.
export function recordResults(store, connection, profile, rows, sample, context = false) {
  // A connection test needs a receipt, but its generated answer has no
  // memory ID or revision to display in the owner's reading history.
  if (sample) return store.recordRead(connection, profile, null, sample, []);
  const revisions = rows.filter(row => Number.isSafeInteger(row.version)).map(row => [row.id, row.version]);
  return store.recordRead(connection, profile, null, sample, rows.map(row => row.id), { revisions, context });
}

export function recordOpen(store, connection, profile, memory) {
  return store.recordRead(connection, profile, memory.id, null, null, { revisions: [[memory.id, memory.version]] });
}

// Separate from file metadata and its generation. A read never contends with
// an upload. Use a fixed number of small records, not one growing list that
// would be rewritten on every lookup. Only the signed-in owner can read them.
export const historyLimit = 100;

const slot = sequence => 'read#' + (sequence % historyLimit);

export function recordReceipt(store, profile, connection, memoryId, sampleId, matches, at, { revisions = [], context } = {}) {
  const ids = memoryId ? [memoryId] : [...new Set(matches ?? [])].slice(0, 50);
  const versions = revisions.filter(([id, v]) => ids.includes(id) && Number.isSafeInteger(v) && v > 0);
  const event = { at, connectionId: connection ?? 'desktop',
    delivery: memoryId ? 'open' : context ? 'context' : 'preview',
    ...(versions.length && { versions: Object.fromEntries(versions) }),
    ...(memoryId ? { memoryId } : { matches: ids, ...(sampleId && { sampleId }) }) };
  if (!store.db) return hostedReceipt(store, profile, event);
  const db = store.db;
  try {
    store.transaction(() => {
      const { sequence } = db.prepare(`INSERT INTO library(profile_id, key, record) VALUES (?, 'read#next', '1')
        ON CONFLICT (profile_id, key) DO UPDATE SET record = CAST(record AS INTEGER) + 1
        RETURNING CAST(record AS INTEGER) AS sequence`).get(profile);
      db.prepare('INSERT OR REPLACE INTO library(profile_id, key, record) VALUES (?, ?, ?)')
        .run(profile, slot(sequence), JSON.stringify({ sequence, ...event }));
    });
  } catch { /* Keep the successful read available if activity recording fails. */ }
  return true;
}

async function hostedReceipt(store, profile, event) {
  try {
    const { Attributes } = await store.client.send(new UpdateCommand({
      TableName: store.table, Key: store.key('PROFILE#' + profile), UpdateExpression: 'ADD readSerial :one',
      ConditionExpression: 'attribute_exists(id) AND attribute_not_exists(archivedAt)',
      ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW',
    }));
    const sequence = Attributes.readSerial;
    // transact checks the profile deletion guard. A delayed write cannot
    // overwrite a newer event that already occupies the same slot.
    return await store.transact([{ Put: {
      TableName: store.table, Item: { ...store.key('LIBRARY#' + profile + '#' + slot(sequence)), sequence, ...event },
      ConditionExpression: 'attribute_not_exists(#seq) OR #seq < :next',
      ExpressionAttributeNames: { '#seq': 'sequence' }, ExpressionAttributeValues: { ':next': sequence },
    } }]);
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') return false;
    // The connection's own permission check and latest successful lookup
    // remain authoritative if activity recording is unavailable.
    return true;
  }
}

async function recentReceipts(store, profile) {
  const rows = await records(store, profile).list('read#');
  return rows.filter(row => row?.sequence && row.connectionId)
    .sort((a, b) => b.sequence - a.sequence).slice(0, historyLimit);
}

export async function readHistory(store, profile) {
  const rows = await recentReceipts(store, profile);
  // Keep historical searches that included real notes alongside a sample.
  const events = rows.filter(row => !row.sampleId || row.matches.some(id => id !== row.sampleId));
  return { limit: historyLimit, events };
}

export async function attachReceipts(store, profile, connections, memoryId) {
  const events = await recentReceipts(store, profile);
  for (const connection of connections) {
    const reads = events.filter(row => row.connectionId === connection.id);
    connection.openReceipt = reads.find(row => row.memoryId === memoryId)?.sequence ?? 0;
    connection.sampleReceipt = reads.find(row => row.sampleId === memoryId)?.sequence ?? 0;
  }
}
