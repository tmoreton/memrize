import { z } from 'zod';
import { QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { profileInput } from './contracts.js';
import { FileError, records } from './file-storage.js';
import { teamRecords } from './team-storage.js';
import { registryKey } from './organizer-inbox.js';

const archivedAt = z.number().int().positive();
export const profileAction = z.discriminatedUnion('action', [
  profileInput.extend({ action: z.literal('rename'), previous: profileInput.shape.name }),
  profileInput.extend({ action: z.literal('archive') }),
  profileInput.extend({ action: z.literal('restore'), archivedAt }),
  profileInput.extend({ action: z.literal('delete'), archivedAt }),
]);

function check(ok, message = 'The profile changed. Refresh and try again.', status = 409) {
  if (!ok) throw new FileError(message, status);
}

function validate(profiles, id, input) {
  const profile = profiles.find(row => row.id === id);
  check(profile, 'Profile not found.', 404);
  check(profile.name === (input.previous ?? input.name) && profile.archivedAt === input.archivedAt);
  check(!profile.deleting || input.action === 'delete', 'Deletion has started. Finish removing this profile.');
  if (input.action === 'rename') {
    check(!profiles.some(row => row.id !== id && row.name.toLowerCase() === input.name.toLowerCase()),
      'A profile with that name already exists.');
  }
  const other = profiles.find(row => row.id !== id && !row.archivedAt);
  if (input.action === 'archive') check(other, 'Keep at least one active profile. Create or restore another one first.');
  return other;
}

async function localProfile(store, user, id, input) {
  const db = store.db;
  teamRecords(store);
  store.transaction(() => {
    validate(store.profiles(user, true), id, input);
    if (input.action === 'delete') {
      // Preserve consumed approval IDs and fingerprints without retaining
      // account, label or profile details from the deleted workspace.
      db.prepare(`INSERT INTO consumed_grants (id, token_hash)
        SELECT id, token_hash FROM grants WHERE profile_id = ?
        UNION ALL SELECT id, token_hash FROM revoked_grants WHERE profile_id = ?`).run(id, id);
      db.prepare('DELETE FROM team_records WHERE pk = ? AND sk = ?').run('USER#' + user, 'ACTIVITY#' + id);
      db.prepare('DELETE FROM profiles WHERE id = ? AND user_id = ?').run(id, user);
    } else if (input.action === 'rename') {
      db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(input.name, id);
    } else {
      db.prepare('UPDATE profiles SET archived_at = ? WHERE id = ?').run(input.action === 'archive' ? Date.now() : null, id);
    }
  });
  if (input.action === 'delete') {
    store.collectNotes(id);
    await store.skills?.removeProfile?.(user, id);
  }
  return { done: true };
}

const nameKey = name => 'NAME#' + name.toLowerCase();
const profileKey = id => 'PROFILE#' + id;
const blockKey = id => 'BLOCKED#' + id;
const target = (store, key) => ({ TableName: store.table, Key: store.key(key) });
const releaseName = (store, name, id) => ({ Delete: { ...target(store, nameKey(name)),
  ConditionExpression: 'id = :id', ExpressionAttributeValues: { ':id': id } } });

// Pause existing connections on archive. A durable block also stops an
// in-flight write from repopulating a profile after permanent removal.
export function profileGuards(store, operations) {
  const scopes = new Set();
  for (const op of operations) {
    const key = op.Put?.Item ?? op.Update?.Key ?? op.Delete?.Key;
    if (key?.pk !== store.pk) continue;
    const [type, profile] = key.sk.split('#');
    if (['MEMORY', 'LIBRARY', 'TRASH', 'TRASH_SETTINGS', 'ACTIVITY'].includes(type)) scopes.add(profile);
  }
  return [...scopes].map(id => ({ ConditionCheck: { ...target(store, blockKey(id)),
    ConditionExpression: 'attribute_not_exists(sk)' } }));
}

// Only a marked, archived profile enters this path. Limit work per request,
// and keep each S3 version reference until removal succeeds. Repeating an
// interrupted batch is safe. The cloud skill bucket retains immutable pins.
async function erase(store, id, input) {
  const table = store.table;
  const db = records(store, id);
  const locked = { ...target(store, profileKey(id)), ConditionExpression: 'deleting = :yes AND archivedAt = :at',
    ExpressionAttributeValues: { ':yes': true, ':at': input.archivedAt } };
  const commit = async operations => store.client.send(new TransactWriteCommand({
    TransactItems: [{ ConditionCheck: locked }, ...operations],
  }));
  for (const type of ['LIBRARY', 'MEMORY', 'TIMELINE', 'TRASH', 'CAPTURE', 'STASH_IMPORT']) {
    const library = type === 'LIBRARY';
    const page = await store.client.send(new QueryCommand({
      TableName: table, ConsistentRead: true, Limit: 75,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': store.pk, ':prefix': type + '#' + id + '#' },
      ProjectionExpression: library ? 'sk, #object, #objects, #parts' : 'sk',
      ...(library && { ExpressionAttributeNames: { '#object': 'object', '#objects': 'objects', '#parts': 'parts' } }),
    }));
    if (!page.Items?.length) continue;
    if (library) {
      const objects = page.Items.flatMap(row => [row.object, ...(row.objects ?? []),
        ...(row.parts ?? []).map(part => part?.object)]).filter(Boolean);
      for (let start = 0; start < objects.length; start += 500) await db.purge(objects.slice(start, start + 500));
    }
    await commit(page.Items.map(row => ({ Delete: target(store, row.sk) })));
    if (page.LastEvaluatedKey) return { done: false };
  }
  const connections = (await store.remoteConnections()).filter(row => row.profileId === id);
  if (connections.length) {
    await commit(connections.slice(0, 75).map(row => ({ Put: { TableName: table,
      Item: { ...store.key('REMOTE_CONNECTION#' + row.id), revokedAt: Date.now() } } })));
    if (connections.length > 75) return { done: false };
  }
  const desktop = await store.read('SETTINGS#DESKTOP');
  await store.client.send(new TransactWriteCommand({ TransactItems: [
    { Delete: locked }, releaseName(store, input.name, id),
    ...['KEYWORD_REV', 'ACTIVITY', 'TRASH_SETTINGS'].map(type => ({ Delete: target(store, type + '#' + id) })),
    ...(desktop?.profileId === id ? [{ Delete: { ...target(store, 'SETTINGS#DESKTOP'),
      ConditionExpression: 'profileId = :id', ExpressionAttributeValues: { ':id': id } } }] : []),
  ] }));
  return { done: true };
}

export async function manageProfile(store, user, id, input) {
  if (store.db) return localProfile(store, user, id, input);
  const profiles = await store.profiles(user, true);
  const other = validate(profiles, id, input);
  if (profiles.find(row => row.id === id).deleting) return erase(store, id, input);
  const update = { ...target(store, profileKey(id)),
    ConditionExpression: '#name = :old AND attribute_not_exists(deleting) AND ' +
      (input.archivedAt ? 'archivedAt = :at' : 'attribute_not_exists(archivedAt)'),
    ExpressionAttributeNames: { '#name': 'name' },
    ExpressionAttributeValues: { ':old': input.previous ?? input.name, ...(input.archivedAt && { ':at': input.archivedAt }) } };
  const writes = [{ Update: update }];
  if (input.action === 'archive') {
    update.UpdateExpression = 'SET archivedAt = :now';
    update.ExpressionAttributeValues[':now'] = Date.now();
    writes.push(store.put(blockKey(id), { blocked: true }), { ConditionCheck: { ...target(store, profileKey(other.id)),
      ConditionExpression: 'attribute_exists(sk) AND attribute_not_exists(archivedAt)' } });
  } else if (input.action === 'restore') {
    update.UpdateExpression = 'REMOVE archivedAt';
    writes.push({ Delete: target(store, blockKey(id)) });
  } else if (input.action === 'rename') {
    update.UpdateExpression = 'SET #name = :new';
    update.ExpressionAttributeValues[':new'] = input.name;
    if (nameKey(input.previous) !== nameKey(input.name)) {
      writes.push(releaseName(store, input.previous, id), store.put(nameKey(input.name), { id }));
    }
  } else {
    // The archived library is frozen. Release saved and reserved bytes once,
    // in the same write that makes the deletion non-reversible and resumable.
    update.UpdateExpression = 'SET deleting = :yes';
    if (process.env.MEMORY_CONSOLIDATION_REGISTRY === '1') {
      writes.push({ Delete: { TableName: store.table, Key: registryKey(user, id) } });
    }
    update.ExpressionAttributeValues[':yes'] = true;
    const library = records(store, id);
    const state = await library.read('state');
    const reserved = (await library.list('upload#')).reduce((sum, row) => sum + row.size, 0);
    if (state?.usedBytes || reserved) writes.push(await library.allocation({ used: -(state?.usedBytes ?? 0), reserved: -reserved }));
  }
  // Default profiles are seeded on first use only, even after a rename or deletion.
  writes.push({ Put: { TableName: store.table, Item: { ...store.key('SETTINGS#PROFILES'), initialized: true } } });
  check(await store.transact(writes));
  return input.action === 'delete' ? erase(store, id, input) : { done: true };
}
