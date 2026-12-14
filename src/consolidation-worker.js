import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { extractWithBedrock } from './consolidation-model.js';
import { runConsolidation } from './consolidation.js';
import { id } from './contracts.js';
import { DynamoStore } from './dynamo-store.js';
import { embeddings } from './vector-memory.js';

const checkpoint = { pk: 'CONSOLIDATION_JOB', sk: 'nightly' };
const registry = 'CONSOLIDATION';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// Begin one sweep per day at 07:00 UTC. Subsequent ticks resume it, even
// across days. After completion each tick costs only one checkpoint read.
export async function sweep({ client, table, remaining, run = runConsolidation, now = Date.now() }) {
  const day = Math.floor((now - 7 * 3600000) / 86400000);
  const stats = { processed: 0, skipped: 0, failed: 0 };
  const embed = embeddings();
  let { Item: state } = await client.send(new GetCommand({ TableName: table, Key: checkpoint, ConsistentRead: true }));
  if (state?.completedDay >= day) return stats;

  // Claim one profile at a time. An overlapping invocation loses its conditional
  // write and stops. A timed-out profile keeps its inbox for the next sweep,
  // without blocking all the profiles after it.
  async function claim(cursor) {
    const next = { ...checkpoint, revision: randomUUID(), ...(cursor ? { cursor } : { completedDay: day }) };
    try {
      await client.send(new PutCommand({ TableName: table, Item: next,
        ...(state ? { ConditionExpression: '#rev = :rev', ExpressionAttributeNames: { '#rev': 'revision' },
          ExpressionAttributeValues: { ':rev': state.revision } } : { ConditionExpression: 'attribute_not_exists(sk)' }) }));
      state = next;
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  for (let page = 0; page < 4 && remaining() > 100000; page++) {
    const { Items = [], LastEvaluatedKey } = await client.send(new QueryCommand({ TableName: table,
      ConsistentRead: true, Limit: 25, KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': registry },
      ...(state?.cursor && { ExclusiveStartKey: { pk: registry, sk: state.cursor } }) }));
    if (!Items.length) {
      await claim(LastEvaluatedKey?.sk);
      break;
    }
    for (const [i, row] of Items.entries()) {
      const last = i === Items.length - 1 && !LastEvaluatedKey;
      if (remaining() <= 100000 || !await claim(last ? null : row.sk)) return stats;
      const { userId, profileId } = row;
      if (row.pk !== registry || typeof userId !== 'string' || !uuid.test(userId) || !id.safeParse(profileId).success ||
          row.sk !== userId + '#' + profileId) {
        stats.skipped++;
        continue;
      }
      try {
        const store = new DynamoStore(client, table, userId, embed);
        if ((await store.profile(userId, profileId))?.id !== profileId) {
          stats.skipped++;
          continue;
        }
        // Each batch rechecks profile consent and the inbox generation.
        for (let n = 0; n < 10; n++) {
          const { pending } = await run(store, profileId, { extract: extractWithBedrock, scheduled: true, finalBatch: n === 9 });
          if (!pending || remaining() <= 100000) break;
        }
        stats.processed++;
      } catch {
        stats.failed++;
      }
    }
    if (!LastEvaluatedKey) break;
  }
  return stats;
}

let client;
export async function handler(event, context) {
  if (process.env.MEMORY_CONSOLIDATION_WORKER !== '1' || !process.env.MEMORY_TABLE ||
      event?.action !== 'nightly-consolidation' || Object.keys(event).length !== 1) throw new Error('Invalid job.');
  try {
    client ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const stats = await sweep({ client, table: process.env.MEMORY_TABLE, remaining: () => context.getRemainingTimeInMillis() });
    if (stats.failed) console.warn('Consolidation profile failures', stats);
    return stats;
  } catch {
    throw new Error('Unable to advance the consolidation schedule.');
  }
}
