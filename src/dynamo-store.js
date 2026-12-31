import { hostedMembership, joinedRows, membership, memberships } from './project-membership.js';
import { embeddingText } from './mail-recall.js';
import { profileGuards } from './profiles.js';
import { projectLookup } from './memory-graph.js';
import { correctionPair, sameRevision, trashEntry } from './trash.js';
import { forgetCaptureKey, forgottenKey } from './organizer-rules.js';
import { keywordMatches, keywordRevision } from './keyword-index.js';
import { recordReceipt } from './read-history.js';
import { embeddings, listVectorMemories, loadRows, suggestVectorMemories, timelineItem, timelineKey } from './vector-memory.js';
import { availableCaptureId, candidate, captureId, newConnectionAutoSave, priorCapture, ownerProject, projectAnchor, projectSubject, retiredCapture } from './auto-save.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, TransactWriteCommand, paginateQuery } from '@aws-sdk/lib-dynamodb';
import { stableId, decisionId, DEFAULT_PROFILES, summarizeMemory, snapshot, priorVersions, contentKey } from './workspace-records.js';
import { detachNeighbor, graphFields, graphNode, graphPageSize, neighborIds, validGraphChanges } from './graph-storage.js';

function fields(row) {
  if (!row) return null;
  const { pk, sk, ...record } = row;
  return record;
}

export function visibleMemory(record, includeEditor = false, includeLinks = includeEditor) {
  if (!record) return null;
  const { pk, sk, embedding, memoryScope, history, editor, autoReceipt, publicationId, agentCoreId, publishedAt,
    contentDigest, captureSubject, status, links, graphVersion, ...memory } = record;
  return { ...memory, ...graphFields(record, includeLinks, includeEditor),
    ...(includeEditor && { ...(autoReceipt && { autoReceipt }), lastEditor: editor ?? null }) };
}

// A full-text edit replaces the row. Guard it, graph changes and deletion
// against both revisions to avoid silently dropping a concurrent link.
function revisionCheck({ version, createdAt, graphVersion = 0 }) {
  return {
    ConditionExpression: '#v = :v AND ' + (graphVersion ? 'graphVersion = :g' : 'attribute_not_exists(graphVersion)')
      + (createdAt != null ? ' AND createdAt = :created' : ''),
    ExpressionAttributeNames: { '#v': 'version' },
    ExpressionAttributeValues: { ':v': version, ...(graphVersion && { ':g': graphVersion }), ...(createdAt != null && { ':created': createdAt }) },
  };
}

export const contentDigest = item => createHash('sha256').update(contentKey(item)).digest('hex');

function canceled(error) {
  return error.name === 'ConditionalCheckFailedException'
    || (error.name === 'TransactionCanceledException'
      && error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')
      && error.CancellationReasons.every(reason => ['None', 'ConditionalCheckFailed'].includes(reason.Code)));
}

const profileKey = id => `PROFILE#${id}`;
const memoryPrefix = id => `MEMORY#${id}#`;
const memoryKey = (profileId, id) => `${memoryPrefix(profileId)}${id}`;
const capturePrefix = (profileId, subject) => `CAPTURE#${profileId}#${subject}#`;
export const captureIndexVersion = 2;

function captureIndexItem(profileId, row) {
  const entry = candidate(row?.body);
  return entry ? { sk: capturePrefix(profileId, entry.subject) + row.id, id: row.id, body: row.body } : null;
}

const remotePrefix = 'REMOTE_CONNECTION#';
const remoteKey = id => `${remotePrefix}${id}`;
export class DynamoStore {
  constructor(client, table, userId, embed = embeddings()) {
    this.embed = embed;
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

  async readPrefix(prefix, projection) {
    const records = [];
    const pages = paginateQuery({ client: this.client }, {
      TableName: this.table, ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': this.pk, ':prefix': prefix },
      ...projection,
    });
    for await (const page of pages) records.push(...(page.Items ?? []).map(fields));
    return records;
  }

  put(sk, item) {
    return { Put: { TableName: this.table, Item: { ...this.key(sk), ...item }, ConditionExpression: 'attribute_not_exists(sk)' } };
  }

  captureIndexWrites(profileId, previous, next) {
    const before = captureIndexItem(profileId, previous);
    const after = captureIndexItem(profileId, next);
    const writes = [];
    if (before && before.sk !== after?.sk) {
      writes.push({ Delete: { TableName: this.table, Key: this.key(before.sk) } });
    }
    if (after) writes.push({ Put: { TableName: this.table, Item: { pk: this.pk, ...after } } });
    return writes;
  }

  async transact(operations, previous, expectedRevision) {
    const TransactItems = [...operations];
    const changed = new Set();
    for (const operation of operations) {
      const key = operation.Put?.Item ?? operation.Delete?.Key;
      if (key?.pk === this.pk && key.sk?.startsWith('MEMORY#')) changed.add(key.sk.split('#')[1]);
    }
    // Imports contain at most 25 notes. Bound embedding concurrency within each transaction.
    for (let start = 0; start < operations.length; start += 4) {
      await Promise.all(operations.slice(start, start + 4).map(async (operation, i) => {
        const item = operation.Put?.Item;
        if (!item?.sk?.startsWith('MEMORY#')) return;
        const profile = item.sk.split('#')[1];
        const next = { ...item, memoryScope: this.pk + '#' + profile,
          embedding: await this.embed(embeddingText(item)) };
        TransactItems[start + i] = { Put: { ...operation.Put, Item: next } };
        const entry = timelineItem(this.pk, profile, item);
        TransactItems.push({ Put: { TableName: this.table, Item: entry } });
        TransactItems.push(...this.captureIndexWrites(profile, previous, item));
        if (previous && timelineKey(profile, previous) !== entry.sk) {
          TransactItems.push({ Delete: { TableName: this.table, Key: this.key(timelineKey(profile, previous)) } });
        }
      }));
    }
    // A single invalidation per affected profile, even for a 25-note batch.
    for (const profile of changed) {
      const marker = keywordRevision(this.table, this.pk, profile);
      // A new matching start may have appeared during the subject lookup.
      if (expectedRevision !== undefined) {
        marker.Put.ConditionExpression = expectedRevision ? 'revision = :expected' : 'attribute_not_exists(sk)';
        if (expectedRevision) marker.Put.ExpressionAttributeValues = { ':expected': expectedRevision };
      }
      TransactItems.push(marker);
    }
    TransactItems.push(...profileGuards(this, operations));
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems }));
        return true;
      } catch (error) {
        if (canceled(error)) return false;
        // Unrelated notes can contend on the same revision marker. Retry
        // only explicit conflicts, retaining all guards and paid embeddings.
        const reasons = error.CancellationReasons;
        if (!changed.size || attempt >= 3 || error.name !== 'TransactionCanceledException'
            || !reasons?.some(r => r.Code === 'TransactionConflict')
            || !reasons.every(r => ['None', 'TransactionConflict'].includes(r.Code))) throw error;
        await delay((15 + Math.random() * 25) * 2 ** attempt);
      }
    }
  }

  async ensureProfiles() {
    const profiles = await this.profiles(this.userId, true);
    if (profiles.length && (profiles.length >= DEFAULT_PROFILES.length || await this.read('SETTINGS#PROFILES'))) return;
    if (!profiles.length) {
      await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key('SETTINGS#ONBOARDING'),
        UpdateExpression: 'SET agentSetupPending = if_not_exists(agentSetupPending, :pending)',
        ExpressionAttributeValues: { ':pending': true },
      }));
    }
    const existing = new Set(profiles.map(profile => profile.name.toLowerCase()));
    for (const name of DEFAULT_PROFILES) {
      if (!existing.has(name.toLowerCase())) await this.ensureDefaultProfile(name);
    }
  }

  async ensureDefaultProfile(name) {
    // Two tabs can open a new workspace while the other tab's transaction is still in progress.
    const nameKey = `NAME#${name.toLowerCase()}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.createProfile(this.userId, name, Date.now());
        return;
      } catch (error) {
        if (error.name !== 'TransactionCanceledException') throw error;
        // Older SDK responses can omit cancellation reasons. The name reservation and
        // profile are committed together, so a consistent read can confirm the winner.
        if (await this.read(nameKey)) return;
        if (attempt >= 4 || error.CancellationReasons?.some(
          reason => !['None', 'TransactionConflict', 'ConditionalCheckFailed'].includes(reason.Code)
        )) throw error;
        await delay(40 * 2 ** attempt + Math.random() * 40);
      }
    }
  }

  async profiles(userId, all = false) {
    if (userId !== this.userId) return [];
    const profiles = await this.readPrefix('PROFILE#');
    return profiles.filter(row => all || !row.archivedAt).sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name))
      .map(({ id, name, archivedAt, deleting, chatgptSharedAt }) => ({ id, name, ...(archivedAt && { archivedAt }), ...(deleting && { deleting }), ...(chatgptSharedAt && { chatgptSharedAt }) }));
  }

  async profile(userId, profileId, includeShare = false) {
    if (userId !== this.userId) return null;
    const profile = await this.read(profileKey(profileId));
    if (!profile || profile.archivedAt) return null;
    const { id, name, chatgptSharedAt: sharedAt, lastLookupAt, lastLookupId, sampleSearchAt, sampleSearchId } = profile;
    return { id, name, ...(includeShare && sharedAt && { chatgptShare: { sharedAt, lastLookupAt, lastLookupId, sampleSearchAt, sampleSearchId } }) };
  }

  chatGPTShareWrites(profileId, now) {
    return [{ Update: { TableName: this.table, Key: this.key(profileKey(profileId)),
      ConditionExpression: 'attribute_exists(id)', UpdateExpression: 'SET chatgptSharedAt = :now',
      ExpressionAttributeValues: { ':now': now } } }, { Update: this.completedSetupUpdate() }];
  }

  async recordChatGPTShare(userId, profileId, now) {
    if (userId !== this.userId) return false;
    return this.transact(this.chatGPTShareWrites(profileId, now));
  }

  async agentProfile() {
    const preference = await this.read('SETTINGS#DESKTOP');
    if (!preference?.profileId) return null;
    const profile = await this.profile(this.userId, preference.profileId);
    if (!profile) return null;
    const { lastSearchAt, sampleSearchId, sampleSearchAt, lastLookupAt, lastLookupId } = preference;
    return { ...profile, lastSearchAt, sampleSearchId, sampleSearchAt, lastLookupAt, lastLookupId };
  }

  async agentSetupPending() {
    return (await this.read('SETTINGS#ONBOARDING'))?.agentSetupPending === true;
  }

  completedSetupUpdate() {
    return { TableName: this.table, Key: this.key('SETTINGS#ONBOARDING'),
      UpdateExpression: 'SET agentSetupPending = :pending', ExpressionAttributeValues: { ':pending': false } };
  }

  async dismissAgentSetup() {
    await this.client.send(new UpdateCommand(this.completedSetupUpdate()));
  }

  async setAgentProfile(profileId) {
    await this.client.send(new UpdateCommand({
      TableName: this.table, Key: this.key('SETTINGS#DESKTOP'),
      UpdateExpression: 'SET profileId = :profile REMOVE lastSearchAt, sampleSearchId, sampleSearchAt, lastLookupAt, lastLookupId',
      ExpressionAttributeValues: { ':profile': profileId },
    }));
  }

  async remoteConnections() {
    const connections = await this.readPrefix(remotePrefix, { FilterExpression: 'attribute_not_exists(revokedAt)' });
    return connections.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  async remoteConnection(id) {
    const row = await this.read(remoteKey(id));
    if (row?.profileId && !await this.profile(this.userId, row.profileId)) return null;
    return row;
  }

  async updateConnection(id, update) {
    try {
      const response = await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key(remoteKey(id)), ReturnValues: 'ALL_NEW', ...update,
      }));
      return fields(response.Attributes);
    } catch (error) {
      if (canceled(error)) return null;
      throw error;
    }
  }

  enableRenewal(id, clientHash, now) {
    // Only owner-created, unpaired bearer connections can be upgraded. Keep the original deadline.
    return this.updateConnection(id, {
      ConditionExpression: 'attribute_not_exists(revokedAt) AND expiresAt > :now AND #client = :token AND #auth = :token AND attribute_not_exists(deviceHashes) AND attribute_not_exists(#project)',
      UpdateExpression: 'SET legacyTokenHash = tokenHash, legacyExpiresAt = expiresAt, tokenHash = :hash, #client = :service, #auth = :credentials',
      ExpressionAttributeNames: { '#client': 'client', '#auth': 'authentication', '#project': 'project' },
      ExpressionAttributeValues: { ':now': now, ':token': 'token', ':hash': clientHash, ':service': 'service', ':credentials': 'client_credentials' },
    });
  }

  renewConnection(connection, accessTokens, now, expiresAt) {
    const version = connection.renewalVersion ?? 0;
    return this.updateConnection(connection.id, {
      ConditionExpression: 'attribute_not_exists(revokedAt) AND expiresAt > :now AND #auth = :credentials AND tokenHash = :hash AND profileId = :profile AND #permission = :permission AND '
        + (version ? 'renewalVersion = :version' : 'attribute_not_exists(renewalVersion)'),
      UpdateExpression: 'SET accessTokens = :tokens, renewedAt = :now, expiresAt = :expires, renewalVersion = :next',
      ExpressionAttributeNames: { '#auth': 'authentication', '#permission': 'permission' },
      ExpressionAttributeValues: { ':now': now, ':expires': expiresAt, ':credentials': 'client_credentials', ':hash': connection.tokenHash,
        ':profile': connection.profileId, ':permission': connection.permission, ':tokens': accessTokens, ':next': version + 1,
        ...(version && { ':version': version }) },
    });
  }

  async approveDevice(id, hash, now) {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key(remoteKey(id)),
        ConditionExpression: 'attribute_exists(sk) AND attribute_not_exists(revokedAt) AND expiresAt > :now AND (attribute_not_exists(#auth) OR #auth <> :service) AND (attribute_not_exists(deviceHashes) OR contains(deviceHashes, :hash) OR size(deviceHashes) < :limit)',
        ExpressionAttributeNames: { '#auth': 'authentication' },
        UpdateExpression: 'ADD deviceHashes :device',
        ExpressionAttributeValues: { ':now': now, ':hash': hash, ':device': new Set([hash]), ':limit': 32, ':service': 'client_credentials' },
      }));
      return true;
    } catch (error) {
      if (canceled(error)) return false;
      throw error;
    }
  }

  remoteConnectionWrites({ profileId, label, permission, authentication, client, autoSave: requested, capture }, tokenHash, now, expiresAt, id, receipt) {
    const autoSave = newConnectionAutoSave(permission, requested);
    const connection = { id, profileId, label, permission, autoSave, authentication, ...(client && { client }),
      ...(capture && { managedCapture: true }), tokenHash, createdAt: now, expiresAt };
    const changes = [this.put(remoteKey(id), connection), { Update: this.completedSetupUpdate() }];
    if (receipt) changes.push(receipt);
    return { connection, changes };
  }

  async createRemoteConnection(input, tokenHash, now, expiresAt, id = randomUUID(), receipt) {
    const { connection, changes } = this.remoteConnectionWrites(input, tokenHash, now, expiresAt, id, receipt);
    return await this.transact(changes) ? connection : null;
  }

  projectGrantWrites(profileId, grants, now, expiresAt) {
    const writes = grants.map(({ id, label, permission, hash, autoSave }) => this.put(remoteKey(id), {
      id, label, profileId, permission, autoSave: newConnectionAutoSave(permission, autoSave), project: true, authentication: 'token', tokenHash: hash, createdAt: now, expiresAt,
    }));
    return [...writes, { Update: this.completedSetupUpdate() }];
  }

  createProjectGrants(profileId, grants, now, expiresAt) {
    return this.transact(this.projectGrantWrites(profileId, grants, now, expiresAt));
  }

  autoSaveUpdate(id, enabled, now) {
    return { Update: { TableName: this.table, Key: this.key(remoteKey(id)),
      UpdateExpression: 'SET autoSave = :enabled',
      ConditionExpression: 'attribute_not_exists(revokedAt) AND expiresAt > :now AND #permission IN (:w, :e)',
      ExpressionAttributeNames: { '#permission': 'permission' },
      ExpressionAttributeValues: { ':enabled': enabled, ':now': now, ':w': 'write', ':e': 'edit' } } };
  }

  async setAutoSave(userId, id, enabled, now) {
    if (userId !== this.userId) return false;
    return this.transact([this.autoSaveUpdate(id, enabled, now)]);
  }

  async captureCandidates(profileId, subject) {
    // Project subjects have had atomic index entries from their first capture.
    // Refuse an overfull subject rather than choosing from a partial result.
    if (subject.startsWith('project-')) {
      const { Items, LastEvaluatedKey } = await this.client.send(new QueryCommand({
        TableName: this.table, ConsistentRead: true, Limit: 25,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': this.pk, ':prefix': capturePrefix(profileId, subject) },
        ProjectionExpression: '#id', ExpressionAttributeNames: { '#id': 'id' },
      }));
      if (LastEvaluatedKey) return null;
      return this.graphRows(profileId, (Items ?? []).map(row => row.id));
    }
    const profile = await this.read(profileKey(profileId));
    // Version 1 is still complete for the original subjects while backfill runs.
    const legacy = profile?.captureIndexVersion === 1 && !['response-length', 'seat-preference'].includes(subject);
    if (!legacy && profile?.captureIndexVersion !== captureIndexVersion) return this.readPrefix(memoryPrefix(profileId), {
      ProjectionExpression: '#id, #body, #status', ExpressionAttributeNames: { '#id': 'id', '#body': 'body', '#status': 'status' },
    });
    // The existing index stores subjects, not lifecycle state. Resolve just
    // those matches to current notes so a metadata change requires no backfill.
    const refs = await this.readPrefix(capturePrefix(profileId, subject), {
      ProjectionExpression: '#id', ExpressionAttributeNames: { '#id': 'id' },
    });
    return this.graphRows(profileId, refs.map(row => row.id));
  }

  async backfillCaptureIndex(profileId, afterId) {
    const { Items, LastEvaluatedKey } = await this.client.send(new QueryCommand({
      TableName: this.table, ConsistentRead: true, Limit: 50,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': this.pk, ':prefix': memoryPrefix(profileId) },
      ProjectionExpression: '#id, #body',
      ExpressionAttributeNames: { '#id': 'id', '#body': 'body' },
      ...(afterId && { ExclusiveStartKey: this.key(memoryKey(profileId, afterId)) }),
    }));
    const rows = Items ?? [];
    let indexed = 0;
    for (const row of rows) {
      const writes = this.captureIndexWrites(profileId, null, row);
      if (!writes.length) continue;
      // If the record changed since this page was read, its writer already maintained the index.
      const current = { ConditionCheck: { TableName: this.table, Key: this.key(memoryKey(profileId, row.id)),
        ConditionExpression: '#body = :body', ExpressionAttributeNames: { '#body': 'body' },
        ExpressionAttributeValues: { ':body': row.body } } };
      if (await this.transact([current, ...writes])) indexed++;
    }
    const next = LastEvaluatedKey?.sk.slice(memoryPrefix(profileId).length) ?? null;
    if (!next) await this.client.send(new UpdateCommand({
      TableName: this.table, Key: this.key(profileKey(profileId)), ConditionExpression: 'attribute_exists(id)',
      UpdateExpression: 'SET captureIndexVersion = :version', ExpressionAttributeValues: { ':version': captureIndexVersion },
    }));
    return { examined: rows.length, indexed, next };
  }

  async autoSave(profileId, statement, label, connection, request) {
    const entry = candidate(statement);
    const project = entry?.projectType;
    const editor = connection?.permission === 'edit' && connection.profileId === profileId && connection.autoSave;
    const editOnly = project && editor;
    const checks = connection ? [{ ConditionCheck: { TableName: this.table, Key: this.key(remoteKey(connection.id)),
      ConditionExpression: 'profileId = :p AND autoSave = :yes AND attribute_not_exists(revokedAt) AND expiresAt > :now AND '
        + (editOnly ? '#permission = :e' : '#permission IN (:w, :e)'),
      ExpressionAttributeNames: { '#permission': 'permission' },
      ExpressionAttributeValues: { ':p': profileId, ':yes': true, ':now': Date.now(), ':e': 'edit',
        ...(!editOnly && { ':w': 'write' }) } } }] : [];
    const receiptWrites = outcome => request ? [request.hosted(outcome)] : [];
    const finish = async outcome => {
      const writes = [...checks, ...receiptWrites(outcome)];
      return !writes.length || await this.transact(writes) ? outcome : null;
    };
    if (!entry || (project && !editor)) return request ? finish({ status: 'skipped' }) : { status: 'skipped' };
    const primary = captureId(profileId, entry);
    const existing = await this.memory(profileId, primary, true);
    // A restored capture may now share a subject with a newer note. Keep the
    // direct-read shortcut only for records without lifecycle changes.
    const rows = existing && !existing.graphVersion && !retiredCapture(existing)
      ? [existing] : await this.captureCandidates(profileId, entry.subject);
    if (!rows) return finish({ status: 'skipped' });
    if (existing && !rows.some(row => row.id === primary)) rows.push(existing);
    const prior = priorCapture(entry, rows, primary);
    if (prior) return finish(prior);
    const occupied = new Set(rows.map(row => row.id));
    if (existing) {
      occupied.add(primary);
      checks.push({ ConditionCheck: { TableName: this.table, Key: this.key(memoryKey(profileId, primary)), ...revisionCheck(existing) } });
    }
    const id = availableCaptureId(primary, key => occupied.has(key));
    const receipt = randomUUID(), now = Date.now();
    const put = this.put(memoryKey(profileId, id), { ...entry.input, id, version: 1, source: 'agent',
      sourceLabel: connection?.label ?? label, createdAt: now, updatedAt: now, autoReceipt: receipt });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const saved = { status: 'saved', id, receipt };
        const forgotten = 'LIBRARY#' + profileId + '#' + forgetCaptureKey(profileId, statement);
        const writes = [...checks, put, ...receiptWrites(saved), { ConditionCheck: {
          TableName: this.table, Key: this.key(forgotten), ConditionExpression: 'attribute_not_exists(sk)',
        } }];
        let revision, named;
        if (project) {
          revision = (await this.read('KEYWORD_REV#' + profileId))?.revision ?? null;
          const lookup = projectLookup(entry.projectName);
          named = lookup.resolve(await Promise.all(lookup.search(this, profileId)));
          if (project === 'start' && (named !== undefined || id !== primary)) return finish({ status: 'skipped' });
          if (project !== 'start' && !named) return finish({ status: 'skipped' });
        }
        if (project && project !== 'start') {
          const starts = await this.captureCandidates(profileId, projectSubject(entry.projectName));
          const anchor = starts && (projectAnchor(profileId, entry, starts) ??
            (!starts.length && ownerProject(profileId, entry, await this.memory(profileId, named, true))));
          if (!anchor || anchor.id !== named) return finish({ status: 'skipped' });
          put.Put.Item.graphVersion = 1;
          writes.push(...hostedMembership(this, profileId, membership(put.Put.Item, anchor, now)),
            this.graphWrite(profileId, { ...anchor, status: anchor.status ?? 'active', links: anchor.links ?? [] }));
          // A previously archived start must not be restored under us.
          for (const row of starts) if (row.id !== anchor.id) writes.push({ ConditionCheck: {
            TableName: this.table, Key: this.key(memoryKey(profileId, row.id)), ...revisionCheck(row),
          } });
        }
        if (await this.transact(writes, undefined, revision)) return saved;
        if (await this.read(forgotten)) return finish({ status: 'skipped' });
        if (await request?.prior()) return null; // Return the winning receipt through the authenticated caller.
        if (checks.length && !await this.transact(checks)) return null;
        const winner = await this.memory(profileId, id);
        if (winner) {
          const result = priorCapture(entry, [winner], id);
          return result && request ? finish(result) : result ?? null;
        }
        if (revision !== undefined && attempt === 3) return finish({ status: 'skipped' });
      } catch (err) {
        if (!err.CancellationReasons?.some(r => r.Code === 'TransactionConflict') || attempt === 3) throw err;
      }
      await delay(30 * (attempt + 1));
    }
    return null;
  }

  undoCapture(profileId, id, receipt) {
    return !!receipt && this.deleteMemory(profileId, id, receipt);
  }

  async revokeRemoteConnection(id, now) {
    try {
      // Keep the consumed ID to prevent reusing an old project approval.
      await this.client.send(new PutCommand({
        TableName: this.table, Item: { ...this.key(remoteKey(id)), revokedAt: now },
        ConditionExpression: 'attribute_exists(sk)',
      }));
      return true;
    } catch (error) {
      if (canceled(error)) return false;
      throw error;
    }
  }

  async createProfile(userId, name, now, libraryRows = []) {
    if (userId !== this.userId) return null;
    const id = randomUUID();
    const written = await this.transact([
      this.put(`NAME#${name.toLowerCase()}`, { id }),
      this.put(profileKey(id), { id, name, createdAt: now, captureIndexVersion }),
      ...libraryRows.map(([key, row]) => this.put('LIBRARY#' + id + '#' + key, row)),
    ]);
    return written ? { id, name } : null;
  }

  keywordMatches(profile, query, terms, loaded) {
    return keywordMatches(this, profile, query, terms, loaded, loadRows);
  }

  async listMemories(profileId, options) {
    const { rows, nextOffset } = await listVectorMemories(this, profileId, options);
    const items = rows.map(row => summarizeMemory(visibleMemory(row, options.includeEditor, options.includeLinks), options));
    return { items, nextOffset };
  }

  suggestMemories(profileId, id) {
    return suggestVectorMemories(this, profileId, id);
  }

  async graphPage(profileId, after, includeCreated = false) {
    const { Items, LastEvaluatedKey } = await this.client.send(new QueryCommand({
      TableName: this.table, ConsistentRead: true, Limit: graphPageSize,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': this.pk, ':prefix': memoryPrefix(profileId) },
      ProjectionExpression: '#id, #title, #kind, #updatedAt, #status, #links, #source, #label, #version' + (includeCreated ? ', #created' : ''),
      ExpressionAttributeNames: { '#id': 'id', '#title': 'title', '#kind': 'kind', '#updatedAt': 'updatedAt',
        '#status': 'status', '#links': 'links', '#source': 'source', '#label': 'sourceLabel', '#version': 'version',
        ...(includeCreated && { '#created': 'createdAt' }) },
      ...(after ? { ExclusiveStartKey: this.key(memoryKey(profileId, after)) } : {}),
    }));
    return { items: (Items ?? []).map(row => graphNode(row, includeCreated)), next: LastEvaluatedKey?.sk.slice(memoryPrefix(profileId).length) ?? null };
  }

  async exportPage(profileId, after) {
    const { Items, LastEvaluatedKey } = await this.client.send(new QueryCommand({
      TableName: this.table, ConsistentRead: true, Limit: 50,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': this.pk, ':prefix': memoryPrefix(profileId) },
      ...(after ? { ExclusiveStartKey: this.key(memoryKey(profileId, after)) } : {}),
    }));
    const items = Items.map(row => ({ ...visibleMemory(row), ...graphFields(row, true) }));
    return { items: items.filter(Boolean), next: LastEvaluatedKey?.sk.slice(memoryPrefix(profileId).length) ?? null };
  }

  async memory(profileId, id, includeEditor = false) { return visibleMemory(await this.read(memoryKey(profileId, id)), includeEditor); }

  async memoryLifetimes(profileId, ids) {
    const rows = await loadRows(this, profileId, ids.map(id => memoryKey(profileId, id)), { lifetimeOnly: true });
    return new Map([...rows.values()].map(row => [row.id, row]));
  }

  async graphRows(profileId, ids, vectors) {
    const keys = [...new Set(ids)].map(id => memoryKey(profileId, id));
    const rows = await loadRows(this, profileId, keys, { includeEmbedding: Boolean(vectors) });
    if (vectors) for (const row of rows.values()) {
      if (row.embedding?.length) vectors.set(row.id, row.embedding);
    }
    return keys.map(key => visibleMemory(rows.get(key), true)).filter(Boolean);
  }

  memoryCheck(profileId, row) {
    return { ConditionCheck: { TableName: this.table, Key: this.key(memoryKey(profileId, row.id)), ...revisionCheck(row) } };
  }

  graphWrite(profileId, row) {
    const check = revisionCheck(row);
    return { Update: { TableName: this.table, Key: this.key(memoryKey(profileId, row.id)), ...check,
      UpdateExpression: 'SET #status = :status, #links = :links, graphVersion = :next',
      ExpressionAttributeNames: { ...check.ExpressionAttributeNames, '#status': 'status', '#links': 'links' },
      ExpressionAttributeValues: { ...check.ExpressionAttributeValues, ':status': row.status, ':links': row.links,
        ':next': (row.graphVersion ?? 0) + 1 } } };
  }

  async updateGraph(profileId, changes, auth, assignment) {
    const connection = auth?.connection;
    if (auth && (connection?.permission !== 'edit' || connection.profileId !== profileId)) return false;
    const rows = await this.graphRows(profileId, changes.map(row => row.id));
    if (!validGraphChanges(changes, new Map(rows.map(row => [row.id, row])))) return false;
    const writes = changes.map(row => this.graphWrite(profileId, row));
    if (assignment) writes.push(...hostedMembership(this, profileId, assignment.ref, assignment.remove));
    if (connection) writes.push(this.connectionCheck(connection));
    return this.transact(writes);
  }

  async history(profileId, id) {
    const row = await this.read(memoryKey(profileId, id));
    return row && [snapshot(row, row.editor), ...(row.history ?? [])];
  }

  async recordRead(connectionId, profileId, memoryId, sampleId, matches, details) {
    const now = Date.now();
    const receipt = () => recordReceipt(this, profileId, connectionId, memoryId, sampleId, matches, now, details);
    if (connectionId === 'chatgpt') {
      if (!memoryId && !sampleId) return Boolean(matches && (await this.profile(this.userId, profileId, true))?.chatgptShare) && receipt();
      try {
        await this.client.send(new UpdateCommand({ TableName: this.table, Key: this.key(profileKey(profileId)),
          ConditionExpression: 'attribute_exists(chatgptSharedAt)',
          UpdateExpression: memoryId ? 'SET lastLookupAt = :now, lastLookupId = :id' : 'SET sampleSearchAt = :now, sampleSearchId = :id',
          ExpressionAttributeValues: { ':now': now, ':id': memoryId || sampleId } }));
        return receipt();
      } catch (error) { if (canceled(error)) return false; throw error; }
    }
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.table, Key: this.key(connectionId ? remoteKey(connectionId) : 'SETTINGS#DESKTOP'),
        ConditionExpression: 'profileId = :profile' + (connectionId ? ' AND attribute_not_exists(revokedAt) AND expiresAt > :now' : ''),
        UpdateExpression: memoryId ? 'SET lastLookupAt = :now, lastLookupId = :id' : sampleId ? 'SET lastSearchAt = :now, sampleSearchId = :sample, sampleSearchAt = :now' : 'SET lastSearchAt = :now',
        ExpressionAttributeValues: { ':now': now, ':profile': profileId, ...(memoryId ? { ':id': memoryId } : sampleId ? { ':sample': sampleId } : {}) },
      }));
      return receipt();
    } catch (error) { if (canceled(error)) return false; throw error; }
  }

  importIndex(profileId) {
    return this.readPrefix(memoryPrefix(profileId), { ProjectionExpression: 'id, #kind, #title, #body',
      ExpressionAttributeNames: { '#kind': 'kind', '#title': 'title', '#body': 'body' } });
  }

  async organizerRows(profileId) {
    const fields = ['id', 'title', 'body', 'kind', 'source', 'sourceLabel', 'createdAt', 'updatedAt',
      'version', 'status', 'links', 'graphVersion'];
    const rows = await this.readPrefix(memoryPrefix(profileId), {
      ProjectionExpression: fields.map(f => '#' + f).join(', '),
      ExpressionAttributeNames: Object.fromEntries(fields.map(f => ['#' + f, f])),
    });
    return joinedRows(rows, await memberships(this, profileId));
  }

  async importMapping(profileId, items) {
    const ids = new Map();
    for (const row of await this.importIndex(profileId)) {
      const key = contentKey(row);
      if (!ids.has(key)) ids.set(key, row.id);
    }
    return items.map(item => ids.get(contentKey(item)) ?? null);
  }

  async markdownCursor(profile, id, legacyId) {
    const cursor = await this.read('MARKDOWN_IMPORT#' + profile + '#' + id);
    if (cursor) return { ...cursor, id };
    const legacy = await this.read('STASH_IMPORT#' + profile + '#' + legacyId);
    return legacy && { ...legacy, id: legacyId, legacy: true };
  }

  async writeMarkdownNote(profile, id, input, editor, now, digest, previous) {
    const version = (previous?.version ?? 0) + 1;
    // Advance existing import cursors in place, including ones created before the upgrade.
    const prefix = previous?.legacy ? 'STASH_IMPORT#' : 'MARKDOWN_IMPORT#';
    const cursor = this.put(prefix + profile + '#' + id, { digest, version });
    if (previous) {
      cursor.Put.ConditionExpression = '#v = :previous';
      cursor.Put.ExpressionAttributeNames = { '#v': 'version' };
      cursor.Put.ExpressionAttributeValues = { ':previous': previous.version };
      return this.editMemory(profile, id, { ...input, version: previous.version }, now, editor, [cursor]);
    }
    const record = { ...input, id, version, source: 'user', sourceLabel: editor, createdAt: now, updatedAt: now };
    return this.transact([cursor, this.put(memoryKey(profile, id), record)]);
  }

  async importMemories(profileId, items, preview, actor, now) {
    for (let retry = 0; retry < 4; retry++) {
      const rows = await this.importIndex(profileId);
      const contents = new Set(rows.map(row => row.contentDigest ?? contentDigest(row)));
      const ids = new Set(rows.map(row => row.id));
      const writes = [];
      for (const item of items) {
        const key = contentKey(item);
        const fingerprint = contentDigest(item);
        if (contents.has(fingerprint)) continue;
        let attempt = 0;
        let id = stableId([key, attempt]);
        while (ids.has(id)) id = stableId([key, ++attempt]);
        ids.add(id);
        contents.add(fingerprint);
        writes.push(this.put(memoryKey(profileId, id), { ...item, id, source: 'user', sourceLabel: actor, createdAt: now, updatedAt: now, version: 1 }));
      }
      if (preview || !writes.length) return writes.length;
      try {
        if (await this.transact(writes)) return writes.length;
      } catch (error) {
        if (error.name !== 'TransactionCanceledException' || !error.CancellationReasons?.some(r => r.Code === 'TransactionConflict')) throw error;
      }
      await delay(40 * 2 ** retry);
    }
    return null;
  }

  async createMemory(profileId, input, source, sourceLabel, now, id = randomUUID()) {
    const memory = { ...input, id, source, sourceLabel, createdAt: now, updatedAt: now, version: 1 };
    return (await this.transact([this.put(memoryKey(profileId, id), memory)])) ? memory : null;
  }

  connectionCheck(connection, now = Date.now()) {
    return { ConditionCheck: {
      TableName: this.table, Key: this.key(remoteKey(connection.id)),
      ConditionExpression: 'attribute_not_exists(revokedAt) AND expiresAt > :now AND #permission = :permission AND profileId = :profile',
      ExpressionAttributeNames: { '#permission': 'permission' },
      ExpressionAttributeValues: { ':now': now, ':permission': connection.permission, ':profile': connection.profileId },
    } };
  }

  async writeRemoteMemory(connection, { deduplicate, ...input }, memoryId, request) {
    const now = Date.now();
    const check = this.connectionCheck(connection, now);
    if (memoryId) {
      if (connection.permission !== 'edit') return null;
      return this.editMemory(connection.profileId, memoryId, input, now, connection.label, [check]);
    }
    if (!['write', 'edit'].includes(connection.permission)) return null;
    const id = deduplicate ? decisionId(connection.profileId, input) : randomUUID();
    const memory = { ...input, id, source: 'agent', sourceLabel: connection.label,
      createdAt: now, updatedAt: now, version: 1 };
    const writes = [check, this.put(memoryKey(connection.profileId, id), memory)];
    if (request) writes.push(request.hosted({ status: 'saved', id }));
    if (await this.transact(writes)) return memory;
    if (!deduplicate || !await this.transact([check])) return null;
    const prior = await this.memory(connection.profileId, id);
    if (prior?.body.toLowerCase() !== input.body.toLowerCase()) return null;
    if (request && !await this.transact([check, request.hosted({ status: 'duplicate', id })])) return null;
    return prior;
  }

  async editMemory(profileId, id, input, now, editor, checks = []) {
    const key = memoryKey(profileId, id);
    const row = await this.read(key);
    if (!row || row.version !== input.version) return null;
    const memory = { ...visibleMemory(row), ...input, updatedAt: now, version: input.version + 1 };
    const history = priorVersions(row.history ?? [], snapshot(row, row.editor));
    const put = this.put(key, { ...memory, ...graphFields(row, true, true), history, editor });
    Object.assign(put.Put, revisionCheck(row));
    return await this.transact([...checks, put], row) ? memory : null;
  }

  async deleteMemory(profileId, id, receipt, removal) {
    const key = this.key(memoryKey(profileId, id));
    const row = await this.read(key.sk);
    if (!row || (receipt && row.version !== 1) || (removal && !sameRevision(row, removal.expected))) return false;
    const check = revisionCheck(row);
    if (receipt) {
      check.ConditionExpression += ' AND autoReceipt = :receipt';
      check.ExpressionAttributeValues[':receipt'] = receipt;
    }
    const pair = removal?.expected.previous;
    const prior = pair && await this.read(memoryKey(profileId, pair.id));
    if (pair && (!removal.days || !sameRevision(prior, pair) || !correctionPair(row, prior))) return false;
    const neighbors = prior ? [] : await this.graphRows(profileId, neighborIds(row));
    const snapshot = ({ embedding, memoryScope, autoReceipt, pk, sk, ...note }) => note;
    const entry = removal?.days && trashEntry(snapshot(row), neighbors, removal.days, prior && snapshot(prior));
    const notes = prior ? [row, prior] : [row];
    const blocks = new Set(notes.flatMap(note => [forgottenKey(profileId, note.body),
      ...(removal?.expected.forget ? [forgetCaptureKey(profileId, note.body)] : [])]));
    const deleted = await this.transact([{ Delete: { TableName: this.table, Key: key, ...check } },
      ...(entry ? [this.put('TRASH#' + profileId + '#' + entry.id, entry)] : []),
      ...neighbors.map(peer => this.graphWrite(profileId, detachNeighbor(peer, id, removal?.expected.forget))),
      ...(prior ? [{ Delete: { TableName: this.table, Key: this.key(memoryKey(profileId, prior.id)), ...revisionCheck(prior) } }] : []),
      ...[...blocks].map(block => ({ Put: { TableName: this.table, Item: this.key('LIBRARY#' + profileId + '#' + block) } })),
      ...notes.flatMap(note => [{ Delete: { TableName: this.table, Key: this.key(timelineKey(profileId, note)) } },
        ...this.captureIndexWrites(profileId, note, null)])]);
    return deleted && entry ? entry : deleted;
  }
}
