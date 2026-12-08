// Operator-invoked Lambda handler. The web and MCP servers expose no route to it.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { DynamoStore } from './dynamo-store.js';
import { AgentCoreStore } from './agentcore-store.js';
import { AgentCoreRecords } from './agentcore-records.js';

export async function handler({ mode }) {
  if (!['inventory', 'migrate'].includes(mode)) throw new Error('Choose inventory or migrate.');
  const owners = JSON.parse(process.env.MEMRIZE_MIGRATION_OWNERS);
  if (!Array.isArray(owners) || !owners.length || owners.some(id => !/^[a-f0-9-]{36}$/u.test(id))) {
    throw new Error('Configure the owner list for this migration.');
  }
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const records = new AgentCoreRecords(new BedrockAgentCoreClient({}), process.env.MEMRIZE_AGENTCORE_MEMORY_ID);
  if (mode === 'migrate' && !records.memoryId) throw new Error('Configure the destination memory.');
  const hash = createHash('sha256');
  const stats = { profiles: 0, memories: 0, published: 0 };
  for (const owner of owners.toSorted()) {
    const index = new DynamoStore(db, process.env.MEMORY_TABLE, owner);
    const cloud = new AgentCoreStore(db, process.env.MEMORY_TABLE, owner, records);
    const profiles = (await index.profiles(owner)).map(p => p.id).sort();
    for (const profile of profiles) {
      stats.profiles++;
      for (const item of await index.readPrefix('MEMORY#' + profile + '#')) {
        const key = 'MEMORY#' + profile + '#' + item.id;
        let row = item;
        if (mode === 'migrate') {
          await cloud.adopt(profile, row);
          for (let i = 0; ; i++) {
            row = await index.read(key);
            if (!row || row.version !== item.version) throw new Error('Workspace edited during migration. Rerun the inventory.');
            if (row.agentCoreId && typeof row.body !== 'string') break;
            if (i >= 60) throw new Error('Publication is still pending. Rerun after the worker catches up.');
            await delay(1500);
          }
        }
        if (typeof row.body !== 'string') {
          if (!records.memoryId) throw new Error('Set the memory ID to verify published records.');
          row = await cloud.hydrate(profile, row);
          stats.published++;
        }
        hash.update(JSON.stringify([owner, profile, row.id, row.version, row.title, row.body, row.kind,
          row.createdAt, row.updatedAt, row.source, row.sourceLabel, row.history ?? []]) + '\n');
        stats.memories++;
      }
    }
  }
  return { ...stats, digest: hash.digest('hex') };
}
