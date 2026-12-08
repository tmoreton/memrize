import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BatchCreateMemoryRecordsCommand, DeleteMemoryRecordCommand, GetMemoryRecordCommand,
  RetrieveMemoryRecordsCommand } from '@aws-sdk/client-bedrock-agentcore';

export function profileNamespace(owner, profileId) {
  const digest = createHash('sha256').update(JSON.stringify([owner, profileId])).digest('hex');
  return '/memrize/' + digest + '/';
}

export class AgentCoreRecords {
  constructor(client, memoryId) {
    this.client = client;
    this.memoryId = memoryId;
  }

  async publish(namespace, row) {
    const reply = await this.client.send(new BatchCreateMemoryRecordsCommand({
      memoryId: this.memoryId, clientToken: row.publicationId, records: [{
        requestIdentifier: row.publicationId, timestamp: new Date(row.updatedAt), namespaces: [namespace],
        content: { text: row.title + '\n' + row.body }, metadata: { memrizeId: { stringValue: row.id } },
      }],
    }));
    const record = reply.successfulRecords?.find(item => item.requestIdentifier === row.publicationId);
    if (reply.failedRecords?.length || !record?.memoryRecordId) throw new Error('AgentCore did not accept the memory.');
    return record.memoryRecordId;
  }

  body(namespace, row, record) {
    const text = record?.content?.text;
    if (!record?.namespaces?.includes(namespace) || row.agentCoreId !== record.memoryRecordId ||
        record.metadata?.memrizeId?.stringValue !== row.id || !text?.startsWith(row.title + '\n')) {
      throw new Error('AgentCore returned an unexpected memory revision.');
    }
    return text.slice(row.title.length + 1);
  }

  async read(namespace, row) {
    const reply = await this.client.send(new GetMemoryRecordCommand({
      memoryId: this.memoryId, namespace, memoryRecordId: row.agentCoreId,
    }));
    return this.body(namespace, row, reply.memoryRecord);
  }

  async search(namespace, query) {
    const reply = await this.client.send(new RetrieveMemoryRecordsCommand({
      memoryId: this.memoryId, namespace, maxResults: 100, searchCriteria: { searchQuery: query, topK: 100 },
    }));
    return (reply.memoryRecordSummaries ?? []).filter(row => row.namespaces?.includes(namespace));
  }

  async remove(namespace, id) {
    const input = { memoryId: this.memoryId, namespace, memoryRecordId: id };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.send(new DeleteMemoryRecordCommand(input));
        return;
      } catch (error) {
        if (error.name === 'ResourceNotFoundException') return;
        if (error.name !== 'ConflictException' || attempt >= 4) throw error;
        await delay(150 * 2 ** attempt);
      }
    }
  }
}
