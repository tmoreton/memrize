// Operator-only Lambda. Each invocation examines one bounded page.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, TransactGetCommand } from '@aws-sdk/lib-dynamodb';
import { candidate } from './auto-save.js';
import { captureIndexVersion, DynamoStore } from './dynamo-store.js';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const pageSize = 50;

async function profiles(db, table, cursor) {
  const page = await db.send(new ScanCommand({
    TableName: table, ConsistentRead: true, Limit: 250, ExclusiveStartKey: cursor ?? undefined,
    FilterExpression: 'begins_with(pk, :user) AND begins_with(sk, :profile)',
    ExpressionAttributeValues: { ':user': 'USER#', ':profile': 'PROFILE#' },
    ProjectionExpression: 'pk, sk, captureIndexVersion',
  }));
  return { profiles: (page.Items ?? []).map(row => ({
    userId: row.pk.slice('USER#'.length), profileId: row.sk.slice('PROFILE#'.length), ready: row.captureIndexVersion === captureIndexVersion,
  })), cursor: page.LastEvaluatedKey ?? null };
}

// Read the pair in one snapshot. A simultaneous edit or delete must not produce a false mismatch.
async function validPair(store, profileId, id, indexKey) {
  const get = sk => ({ Get: { TableName: store.table, Key: store.key(sk),
    ProjectionExpression: '#id, #body', ExpressionAttributeNames: { '#id': 'id', '#body': 'body' } } });
  const { Responses } = await store.client.send(new TransactGetCommand({
    TransactItems: [get('MEMORY#' + profileId + '#' + id), get(indexKey)],
  }));
  const memory = Responses[0]?.Item, indexed = Responses[1]?.Item;
  const entry = candidate(memory?.body);
  if (!entry || indexKey !== 'CAPTURE#' + profileId + '#' + entry.subject + '#' + id) return !indexed;
  return Boolean(indexed && memory.id === id && indexed.id === id && indexed.body === memory.body);
}

async function verify(store, profileId, cursor) {
  const counts = { examined: 0, indexed: 0, notReady: 0, mismatches: 0 };
  if (!cursor && (await store.read('PROFILE#' + profileId))?.captureIndexVersion !== captureIndexVersion) {
    return { counts: { ...counts, notReady: 1 }, cursor: null };
  }
  const phase = cursor?.phase ?? 'memories';
  if (!['memories', 'entries'].includes(phase)) throw new Error('Invalid verification phase.');
  const memoryPrefix = 'MEMORY#' + profileId + '#', capturePrefix = 'CAPTURE#' + profileId + '#';
  const prefix = phase === 'memories' ? memoryPrefix : capturePrefix;
  if (cursor?.after !== undefined && !cursor.after.startsWith(prefix)) throw new Error('Invalid verification cursor.');
  const page = await store.client.send(new QueryCommand({
    TableName: store.table, ConsistentRead: true, Limit: pageSize,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': store.pk, ':prefix': prefix },
    ProjectionExpression: 'sk, #body', ExpressionAttributeNames: { '#body': 'body' },
    ...(cursor?.after && { ExclusiveStartKey: store.key(cursor.after) }),
  }));
  const pairs = [];
  for (const row of page.Items ?? []) {
    if (phase === 'entries') {
      counts.indexed++;
      pairs.push({ id: row.sk.slice(row.sk.lastIndexOf('#') + 1), indexKey: row.sk });
    } else {
      counts.examined++;
      const entry = candidate(row.body);
      const id = row.sk.slice(memoryPrefix.length);
      if (entry) pairs.push({ id, indexKey: capturePrefix + entry.subject + '#' + id });
    }
  }
  for (let start = 0; start < pairs.length; start += 4) {
    const matches = await Promise.all(pairs.slice(start, start + 4).map(({ id, indexKey }) =>
      validPair(store, profileId, id, indexKey)));
    counts.mismatches += matches.filter(match => !match).length;
  }
  if (page.LastEvaluatedKey) return { counts, cursor: { phase, after: page.LastEvaluatedKey.sk } };
  return { counts, cursor: phase === 'memories' ? { phase: 'entries' } : null };
}

export async function migrateCaptureIndex({ mode, userId, profileId, cursor }, db, table) {
  if (mode === 'profiles') return profiles(db, table, cursor);
  if (!['backfill', 'verify'].includes(mode)) throw new Error('Invalid migration mode.');
  if (![userId, profileId].every(id => typeof id === 'string' && id.length && !id.includes('#'))) {
    throw new Error('A valid owner and profile are required.');
  }
  const store = new DynamoStore(db, table, userId);
  if (mode === 'verify') return verify(store, profileId, cursor);
  if (cursor != null && (typeof cursor !== 'string' || !cursor.length || cursor.includes('#'))) {
    throw new Error('Invalid backfill cursor.');
  }
  if (!cursor && (await store.read('PROFILE#' + profileId))?.captureIndexVersion === captureIndexVersion) {
    return { counts: { examined: 0, indexed: 0, skipped: 1 }, cursor: null };
  }
  const { examined, indexed, next } = await store.backfillCaptureIndex(profileId, cursor);
  return { counts: { examined, indexed, skipped: 0 }, cursor: next };
}

export function handler(event) {
  return migrateCaptureIndex(event, client, process.env.MEMORY_TABLE);
}
