import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { DynamoStore, visibleMemory, contentDigest } from './dynamo-store.js';
import { profileNamespace } from './agentcore-records.js';
import { candidate } from './auto-save.js';
import { rankMemories, searchTerms, summarizeMemory } from './workspace-records.js';

// DynamoDB commits permission checks, version changes and the pending publication
// together. The stream worker moves each accepted body to AgentCore, then removes
// the staging copy. Old clients can read legacy rows through the same API.
export class AgentCoreStore extends DynamoStore {
  constructor(client, table, userId, records) {
    super(client, table, userId);
    this.records = records;
  }

  transact(operations) {
    return super.transact(operations.map(operation => {
      const put = operation.Put;
      if (!put?.Item.sk.startsWith('MEMORY#')) return operation;
      const subject = candidate(put.Item.body)?.subject;
      return { Put: { ...put, Item: { ...put.Item, publicationId: randomUUID(), contentDigest: contentDigest(put.Item),
        ...(subject && { captureSubject: subject }) } } };
    }));
  }

  async adopt(profileId, row) {
    if (!row || row.publicationId || row.agentCoreId) return;
    const subject = candidate(row.body)?.subject;
    try {
      await this.client.send(new UpdateCommand({ TableName: this.table, Key: this.key('MEMORY#' + profileId + '#' + row.id),
        UpdateExpression: 'SET publicationId = :token, contentDigest = :digest' + (subject ? ', captureSubject = :subject' : ''),
        ConditionExpression: 'attribute_exists(#body) AND attribute_not_exists(publicationId) AND #v = :version',
        ExpressionAttributeNames: { '#body': 'body', '#v': 'version' },
        ExpressionAttributeValues: { ':version': row.version, ':token': randomUUID(), ':digest': contentDigest(row), ...(subject && { ':subject': subject }) } }));
    } catch (error) { if (error.name !== 'ConditionalCheckFailedException') throw error; }
  }

  async hydrate(profileId, row) {
    await this.adopt(profileId, row);
    if (!row || typeof row.body === 'string') return row;
    const namespace = profileNamespace(this.userId, profileId);
    try { return { ...row, body: await this.records.read(namespace, row) }; }
    catch (error) {
      if (error.name !== 'ResourceNotFoundException') throw error;
      // An edit or deletion can retire this immutable revision after the index read.
      const latest = await super.read('MEMORY#' + profileId + '#' + row.id);
      if (latest?.agentCoreId === row.agentCoreId) throw error;
      return this.hydrate(profileId, latest);
    }
  }

  async read(sk) {
    const row = await super.read(sk);
    return sk.startsWith('MEMORY#') ? this.hydrate(sk.split('#')[1], row) : row;
  }

  async captureCandidates(profileId, subject) {
    const rows = await super.readPrefix('MEMORY#' + profileId + '#');
    const relevant = rows.filter(row => row.captureSubject === subject || (!row.contentDigest && candidate(row.body)?.subject === subject));
    return (await Promise.all(relevant.map(row => this.hydrate(profileId, row)))).filter(Boolean);
  }

  importIndex(profileId) {
    return super.readPrefix('MEMORY#' + profileId + '#');
  }

  async listMemories(profileId, { query, kind, limit, offset, includeEditor = false }) {
    const rows = (await super.readPrefix('MEMORY#' + profileId + '#')).filter(row => !kind || row.kind === kind);
    let ordered;
    if (query) {
      const namespace = profileNamespace(this.userId, profileId);
      const active = new Map(rows.filter(row => row.agentCoreId).map(row => [row.agentCoreId, row]));
      const hits = active.size ? await this.records.search(namespace, query) : [];
      // AgentCore's semantic index is asynchronous. A recent write remains
      // searchable by its exact words immediately, including during publication.
      const available = new Set(hits.map(hit => hit.memoryRecordId));
      const recent = rows.filter(row => !row.agentCoreId || (!available.has(row.agentCoreId) && Date.now() - row.publishedAt < 60_000));
      const recentRows = await Promise.all(recent.map(row => this.hydrate(profileId, row)));
      const exact = rankMemories(recentRows.filter(Boolean), searchTerms(query));
      const matches = new Map(exact.map(row => [row.id, row]));
      for (const hit of hits) {
        const row = active.get(hit.memoryRecordId);
        if (row && !matches.has(row.id)) matches.set(row.id, { ...row, body: this.records.body(namespace, row, hit) });
      }
      ordered = [...matches.values()];
    } else {
      ordered = rows.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    }
    const page = await Promise.all(ordered.slice(offset, offset + limit).map(row => this.hydrate(profileId, row)));
    return { items: page.filter(Boolean).map(row => summarizeMemory(visibleMemory(row, includeEditor))),
      nextOffset: offset + limit < ordered.length ? offset + limit : null };
  }
}
