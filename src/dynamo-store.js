import { randomUUID } from 'node:crypto';
import { GetCommand, UpdateCommand, TransactWriteCommand, paginateQuery } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_PROFILES, summarizeMemory } from './workspace-records.js';

function fields(row) {
  if (!row) return null;
  const { pk, sk, ...record } = row;
  return record;
}

function canceled(error) {
  return error.name === 'ConditionalCheckFailedException'
    || (error.name === 'TransactionCanceledException'
      && error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')
      && error.CancellationReasons.every(reason => ['None', 'ConditionalCheckFailed'].includes(reason.Code)));
}

const profileKey = id => `PROFILE#${id}`;
const memoryPrefix = id => `MEMORY#${id}#`;
const memoryKey = (profileId, id) => `${memoryPrefix(profileId)}${id}`;
const remotePrefix = 'REMOTE_CONNECTION#';
const remoteKey = id => `${remotePrefix}${id}`;
const words = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export class DynamoStore {
  constructor(client, table, userId) {
    this.client = client;
    this.table = table;
    this.userId = userId;
    // Requests use the partition of the verified Cognito subject.
    this.pk = `USER#${userId}`;
  }

  key(sk) { return { pk: this.pk, sk }; }

  async read(sk) {
    const { Item } = await this.client.send(new GetCommand({ TableName: this.table, Key: this.key(sk), ConsistentRead: true }));
    return fields(Item);
  }

  async readPrefix(prefix) {
    const records = [];
    const pages = paginateQuery({ client: this.client }, {
      TableName: this.table, ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': this.pk, ':prefix': prefix },
    });
    for await (const page of pages) records.push(...(page.Items ?? []).map(fields));
    return records;
  }

  put(sk, item) {
    return { Put: { TableName: this.table, Item: { ...this.key(sk), ...item }, ConditionExpression: 'attribute_not_exists(sk)' } };
  }

  async transact(TransactItems) {
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems }));
      return true;
    } catch (error) {
      if (canceled(error)) return false;
      throw error;
    }
  }

  async ensureProfiles() {
    const profiles = await this.profiles(this.userId);
    const existing = new Set(profiles.map(profile => profile.name.toLowerCase()));
    for (const name of DEFAULT_PROFILES) {
      if (!existing.has(name.toLowerCase())) await this.createProfile(this.userId, name, Date.now());
    }
  }

  async profiles(userId) {
    if (userId !== this.userId) return [];
    const profiles = await this.readPrefix('PROFILE#');
    return profiles.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name))
      .map(({ id, name }) => ({ id, name }));
  }

  async profile(userId, profileId) {
    if (userId !== this.userId) return null;
    const profile = await this.read(profileKey(profileId));
    return profile && { id: profile.id, name: profile.name };
  }

  async agentProfile() {
    const preference = await this.read('SETTINGS#DESKTOP');
    return preference?.profileId ? this.profile(this.userId, preference.profileId) : null;
  }

  async setAgentProfile(profileId) {
    await this.client.send(new UpdateCommand({
      TableName: this.table, Key: this.key('SETTINGS#DESKTOP'),
      UpdateExpression: 'SET profileId = :profile',
      ExpressionAttributeValues: { ':profile': profileId },
    }));
  }

  async remoteConnections() {
    const connections = await this.readPrefix(remotePrefix);
    return connections.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  remoteConnection(id) { return this.read(remoteKey(id)); }

  async createRemoteConnection({ profileId, label }, tokenHash, now, expiresAt) {
    const id = randomUUID();
    const connection = { id, profileId, label, tokenHash, createdAt: now, expiresAt };
    return await this.transact([this.put(remoteKey(id), connection)]) ? connection : null;
  }

  async revokeRemoteConnection(id, now) {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key(remoteKey(id)),
        ConditionExpression: 'attribute_exists(sk)',
        UpdateExpression: 'SET revokedAt = if_not_exists(revokedAt, :now)',
        ExpressionAttributeValues: { ':now': now },
      }));
      return true;
    } catch (error) {
      if (canceled(error)) return false;
      throw error;
    }
  }

  async createProfile(userId, name, now) {
    if (userId !== this.userId) return null;
    const id = randomUUID();
    const written = await this.transact([
      this.put(`NAME#${name.toLowerCase()}`, { id }),
      this.put(profileKey(id), { id, name, createdAt: now }),
    ]);
    return written ? { id, name } : null;
  }

  async listMemories(profileId, { query, kind, limit, offset }) {
    const terms = query ? words(query).slice(0, 12) : [];
    const matches = (await this.readPrefix(memoryPrefix(profileId))).filter(memory => {
      if (kind && memory.kind !== kind) return false;
      if (!terms.length) return true;
      const typed = words(`${memory.title} ${memory.body}`);
      return terms.every(term => typed.some(word => word.startsWith(term)));
    });
    matches.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    const end = offset + limit;
    return { items: matches.slice(offset, end).map(summarizeMemory), nextOffset: matches.length > end ? end : null };
  }

  memory(profileId, id) { return this.read(memoryKey(profileId, id)); }

  async createMemory(profileId, input, source, sourceLabel, now) {
    const id = randomUUID();
    const memory = { ...input, id, source, sourceLabel, createdAt: now, updatedAt: now, version: 1 };
    return (await this.transact([this.put(memoryKey(profileId, id), memory)])) ? memory : null;
  }

  async editMemory(profileId, id, { title, body, kind, version }, now) {
    try {
      const { Attributes } = await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key(memoryKey(profileId, id)), ReturnValues: 'ALL_NEW',
        ConditionExpression: 'version = :version',
        UpdateExpression: 'SET #title = :title, #body = :body, #kind = :kind, updatedAt = :now, version = :next',
        ExpressionAttributeNames: { '#title': 'title', '#body': 'body', '#kind': 'kind' },
        ExpressionAttributeValues: { ':title': title, ':body': body, ':kind': kind, ':now': now, ':version': version, ':next': version + 1 },
      }));
      return fields(Attributes);
    } catch (error) { if (canceled(error)) return null; throw error; }
  }

  deleteMemory(profileId, id) {
    return this.transact([{ Delete: { TableName: this.table, Key: this.key(memoryKey(profileId, id)),
      ConditionExpression: 'attribute_exists(sk)' } }]);
  }
}
