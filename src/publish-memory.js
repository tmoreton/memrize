import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { profileNamespace } from './agentcore-records.js';

// Stream records are ordered for each memory key. Every new revision uses a
// stable idempotency token so a Lambda retry can recover a partially applied save.
export async function publishChange(db, table, records, change) {
  const key = unmarshall(change.Keys);
  const [prefix, profile, id] = key.sk.split('#');
  if (prefix !== 'MEMORY' || !key.pk.startsWith('USER#') || !profile || !id) return;
  const namespace = profileNamespace(key.pk.slice(5), profile);
  const before = change.OldImage && unmarshall(change.OldImage);
  const next = change.NewImage && unmarshall(change.NewImage);
  if (next?.publicationId && typeof next.body === 'string') {
    const agentCoreId = await records.publish(namespace, next);
    try {
      await db.send(new UpdateCommand({ TableName: table, Key: key,
        UpdateExpression: 'SET agentCoreId = :record, publishedAt = :now REMOVE #body',
        ConditionExpression: 'publicationId = :publication AND attribute_exists(#body)',
        ExpressionAttributeNames: { '#body': 'body' },
        ExpressionAttributeValues: { ':record': agentCoreId, ':publication': next.publicationId, ':now': Date.now() } }));
    } catch (error) {
      if (error.name !== 'ConditionalCheckFailedException') throw error;
      const { Item } = await db.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
      if (Item?.agentCoreId !== agentCoreId) await records.remove(namespace, agentCoreId);
    }
  }
  if (before?.agentCoreId && before.agentCoreId !== next?.agentCoreId) {
    await records.remove(namespace, before.agentCoreId);
  }
}

export async function publishBatch(event, db, table, records) {
  for (const record of event.Records) await publishChange(db, table, records, record.dynamodb);
}
