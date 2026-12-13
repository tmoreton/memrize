import { keywordRevision } from './keyword-index.js';
// One-time operator Lambda. The public workspace has no handler or IAM grants for this operation.
import { createHash } from 'node:crypto';
import { BedrockAgentCoreClient, GetMemoryRecordCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { contentDigest } from './dynamo-store.js';
import { dimensions, embeddings, timelineItem } from './vector-memory.js';

const legacyFields = ['agentCoreId', 'publicationId', 'publishedAt', 'captureSubject', 'contentDigest'];
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const legacy = new BedrockAgentCoreClient({});
const embed = embeddings();

function namespaceFor(owner, profile) {
  return '/memrize/' + createHash('sha256').update(JSON.stringify([owner, profile])).digest('hex') + '/';
}

export function legacyBody(owner, profile, row, record) {
  const namespace = namespaceFor(owner, profile);
  const text = record?.content?.text;
  if (!record?.namespaces?.includes(namespace) || record.memoryRecordId !== row.agentCoreId ||
      record.metadata?.memrizeId?.stringValue !== row.id || !text?.startsWith(row.title + '\n')) {
    throw new Error('Legacy revision failed identity verification.');
  }
  return text.slice(row.title.length + 1);
}

export async function handler({ cursor, mode = 'verify' }) {
  if (!['copy', 'verify', 'finish'].includes(mode)) throw new Error('Invalid migration mode.');
  const table = process.env.MEMORY_TABLE, memoryId = process.env.LEGACY_MEMORY_ID;
  const page = await db.send(new ScanCommand({ TableName: table, ConsistentRead: true, Limit: 25,
    ExclusiveStartKey: cursor, FilterExpression: 'begins_with(pk, :user) AND (begins_with(sk, :mem) OR begins_with(sk, :time))',
    ExpressionAttributeValues: { ':user': 'USER#', ':mem': 'MEMORY#', ':time': 'TIMELINE#' } }));
  const counts = { memories: 0, matchedLegacy: 0, copied: 0, incomplete: 0, staleRefs: 0, conflicts: 0 };
  for (const row of page.Items ?? []) {
    const key = { pk: row.pk, sk: row.sk };
    const [type, profile] = row.sk.split('#');
    if (type === 'TIMELINE') {
      const canonical = { pk: row.pk, sk: row.memoryKey };
      const { Item } = await db.send(new GetCommand({ TableName: table, Key: canonical, ConsistentRead: true }));
      if (!Item || timelineItem(row.pk, profile, Item).sk !== row.sk) {
        counts.staleRefs++;
        if (mode === 'finish') {
          const guard = Item ? { ConditionExpression: '#v = :v AND updatedAt = :at',
            ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': Item.version, ':at': Item.updatedAt } }
            : { ConditionExpression: 'attribute_not_exists(pk)' };
          await db.send(new TransactWriteCommand({ TransactItems: [
            { ConditionCheck: { TableName: table, Key: canonical, ...guard } }, { Delete: { TableName: table, Key: key } }] }));
        }
      }
      continue;
    }
    counts.memories++;
    let body = row.body;
    if (row.agentCoreId) {
      const owner = row.pk.slice(5);
      const namespace = namespaceFor(owner, profile);
      const { memoryRecord } = await legacy.send(new GetMemoryRecordCommand({ memoryId, namespace, memoryRecordId: row.agentCoreId }));
      const text = legacyBody(owner, profile, row, memoryRecord);
      if (typeof body === 'string' && body !== text) throw new Error('Legacy text differs from DynamoDB.');
      body = text;
      counts.matchedLegacy++;
    }
    if (typeof body !== 'string' || (row.contentDigest && contentDigest({ ...row, body }) !== row.contentDigest)) {
      throw new Error('Missing memory body or content digest mismatch.');
    }
    const entry = timelineItem(row.pk, profile, { ...row, body });
    const scope = row.pk + '#' + profile;
    const { Item: ref } = await db.send(new GetCommand({ TableName: table, Key: {pk: row.pk, sk: entry.sk}, ConsistentRead: true }));
    const ready = row.body === body && row.embedding?.length === dimensions && row.memoryScope === scope &&
      ref?.memoryKey === row.sk && ref?.version === row.version && ref?.kind === row.kind;
    if (!ready) counts.incomplete++;
    if (mode === 'verify' || (ready && (mode === 'copy' || !legacyFields.some(name => name in row)))) continue;
    const names = { '#v': 'version', '#body': 'body' };
    const values = { ':v': row.version, ':at': row.updatedAt, ':body': body, ':scope': scope,
      ':vec': ready ? row.embedding : await embed(row.title + '\n' + body) };
    try {
      await db.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: table, Key: key, ConditionExpression: '#v = :v AND updatedAt = :at',
          UpdateExpression: 'SET #body = :body, memoryScope = :scope, embedding = :vec' +
            (mode === 'finish' ? ' REMOVE ' + legacyFields.join(', ') : ''),
          ExpressionAttributeNames: names, ExpressionAttributeValues: values } },
        { Put: { TableName: table, Item: entry } }, keywordRevision(table, row.pk, profile),
      ] }));
      counts.copied++;
    } catch (err) {
      if (!err.CancellationReasons?.some(r => r.Code === 'ConditionalCheckFailed')) throw err;
      counts.conflicts++;
    }
  }
  return { counts, cursor: page.LastEvaluatedKey };
}
