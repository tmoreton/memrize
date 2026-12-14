import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

export class FileError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const blockBytes = 96 * 1024;
const conflict = () => new FileError('The library changed. Refresh and try again.', 409);
const disabled = () => new FileError('This connection cannot change the file library.', 403);
const accountKey = 'QUOTA#FILES';
const accountLimit = 500 * 1024 * 1024;

async function transact(store, operations) {
  try {
    return await store.transact(operations);
  } catch (error) {
    // Simultaneous profile writes can also contend on the account row.
    // Only a definite cancellation is safe to treat like a lost condition.
    if (error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some(reason => reason.Code === 'TransactionConflict') &&
        error.CancellationReasons.every(reason => ['None', 'TransactionConflict', 'ConditionalCheckFailed'].includes(reason.Code))) return false;
    throw error;
  }
}

// Older profiles have separate counters and can already have staged uploads.
// Bootstrap once, using only those small records. All size-changing writes
// require this row first, so a simultaneous initializer can only win before
// (and never overwrite) the first transaction changing the aggregate.
async function hostedStorage(store) {
  const current = await store.read(accountKey);
  if (current) return current;
  const profiles = await store.profiles(store.userId, true);
  const total = { allocatedBytes: 0, reservedBytes: 0 };
  for (let i = 0; i < profiles.length; i += 8) {
    await Promise.all(profiles.slice(i, i + 8).map(async ({ id }) => {
      const prefix = 'LIBRARY#' + id + '#';
      const state = await store.read(prefix + 'state');
      if (!state) return;
      const uploads = await store.readPrefix(prefix + 'upload#');
      const pending = uploads.reduce((sum, item) => sum + item.size, 0);
      total.allocatedBytes += state.usedBytes + pending;
      total.reservedBytes += pending;
    }));
  }
  if (await transact(store, [store.put(accountKey, total)])) return total;
  const winner = await store.read(accountKey);
  if (!winner) throw conflict();
  return winner;
}

export async function accountStorage(store, owner) {
  if (store.db) {
    // Local workspaces have no aggregate cap. Compute this only when the
    // owner opens settings, without adding a persistent SQLite counter.
    const totals = store.db.prepare(`SELECT
      coalesce(sum(CASE WHEN key = 'state' THEN json_extract(record,'$.usedBytes') END),0) AS usedBytes,
      coalesce(sum(CASE WHEN key != 'state' THEN json_extract(record,'$.size') END),0) AS reservedBytes
      FROM profiles p JOIN library l ON p.id=l.profile_id
      WHERE p.user_id=? AND (key='state' OR (key >= 'upload#' AND key < 'upload$'))`).get(owner);
    return { ...totals, limitBytes: null };
  }
  if (owner !== store.userId) throw disabled();
  const { allocatedBytes, reservedBytes } = await hostedStorage(store);
  return { usedBytes: allocatedBytes - reservedBytes, reservedBytes, limitBytes: accountLimit };
}

// Preflight before extraction or S3 writes. The conditional update below is
// authoritative across profiles, including two overlapping Lambda requests.
// A transfer from reserved to saved does not charge a second time.
async function allocation(store, { used = 0, reserved = 0 }) {
  if (store.db) return;
  const net = used + reserved;
  const { allocatedBytes } = await hostedStorage(store);
  if (net > 0 && allocatedBytes + net > accountLimit) {
    throw new FileError('The account file limit would be exceeded. The owner can check storage under Files → Access & retention.', 409);
  }
  const values = { ':net': net, ':reserved': reserved, ':bound': net > 0 ? accountLimit - net : -net };
  let condition = net > 0 ? 'allocatedBytes <= :bound' : 'allocatedBytes >= :bound';
  if (reserved < 0) {
    condition += ' AND reservedBytes >= :release';
    values[':release'] = -reserved;
  }
  return { Update: { TableName: store.table, Key: store.key(accountKey),
    UpdateExpression: 'SET allocatedBytes = allocatedBytes + :net, reservedBytes = reservedBytes + :reserved',
    ConditionExpression: condition, ExpressionAttributeValues: values } };
}

// All metadata changes in a profile compare and rotate a single generation.
// This makes the quota, links and version checks one conditional transaction.
export function records(store, profileId) {
  const scope = 'LIBRARY#' + profileId + '#';
  const key = name => store.key(scope + name);
  const local = store.db;
  const read = name => {
    if (!local) return store.read(scope + name);
    const row = local.prepare('SELECT record FROM library WHERE profile_id = ? AND key = ?').get(profileId, name);
    return row && JSON.parse(row.record);
  };
  const list = prefix => {
    if (!local) return store.readPrefix(scope + prefix);
    return local.prepare('SELECT record FROM library WHERE profile_id = ? AND key >= ? AND key < ? ORDER BY key')
      .all(profileId, prefix, prefix + '\uffff').map(row => JSON.parse(row.record));
  };
  // A restore page can include note or graph writes. Advance its cursor in
  // the same transaction so an interrupted request cannot strand the page.
  async function commit(state, changes, connection, charge, extra) {
    const generation = randomUUID();
    const rows = [...changes, ['state', { ...state, generation }]];
    if (local) return store.transaction(() => {
      if (!local.prepare('SELECT 1 FROM profiles WHERE id = ? AND archived_at IS NULL').get(profileId)) throw disabled();
      if (read('state')?.generation !== state.generation) throw conflict();
      if (connection && (!read('access#' + connection.id) ||
          !local.prepare('SELECT id FROM grants WHERE profile_id = ? AND id = ? AND revoked_at IS NULL AND expires_at > ?')
            .get(profileId, connection.id, Date.now()))) throw disabled();
      extra?.local();
      const put = local.prepare('INSERT OR REPLACE INTO library(profile_id,key,record,bytes) VALUES (?,?,?,?)');
      const remove = local.prepare('DELETE FROM library WHERE profile_id = ? AND key = ?');
      for (const [name, record, bytes] of rows) {
        if (record) put.run(profileId, name, JSON.stringify(record), bytes ?? null);
        else remove.run(profileId, name);
      }
    });
    const operations = rows.map(([name, record]) => {
      if (!record) return { Delete: { TableName: store.table, Key: key(name) } };
      const put = { TableName: store.table, Item: { ...key(name), ...record } };
      if (name === 'state') Object.assign(put, state.generation
        ? { ConditionExpression: '#gen = :g', ExpressionAttributeNames: { '#gen': 'generation' },
          ExpressionAttributeValues: { ':g': state.generation } }
        : { ConditionExpression: 'attribute_not_exists(sk)' });
      return { Put: put };
    });
    if (connection) {
      if (!await read('access#' + connection.id)) throw disabled();
      operations.push({ ConditionCheck: { TableName: store.table, Key: store.key('REMOTE_CONNECTION#' + connection.id),
        ConditionExpression: 'profileId = :p AND expiresAt > :now AND attribute_not_exists(revokedAt) AND #permission = :permission',
        ExpressionAttributeNames: { '#permission': 'permission' },
        ExpressionAttributeValues: { ':p': profileId, ':now': Date.now(), ':permission': connection.permission } } });
    }
    if (charge) operations.push(charge);
    if (extra) operations.push(...extra.hosted);
    if (!await transact(store, operations)) throw conflict();
  }

  // Each version is written once to an opaque, unique key. Never follow a
  // client-provided key or fall back to the current S3 object on a miss.
  const storage = store.fileStorage;
  const prefix = 'artifacts/' + digest(store.userId + ':' + profileId) + '/';
  async function upload(bytes, sha) {
    if (local) return null;
    const Key = prefix + randomUUID();
    const { VersionId } = await storage.client.send(new PutObjectCommand({
      Bucket: storage.bucket, Key, IfNoneMatch: '*', Body: bytes, ContentType: 'application/octet-stream',
      ChecksumSHA256: Buffer.from(sha, 'hex').toString('base64'), ServerSideEncryption: 'AES256',
    }));
    if (!VersionId) throw new FileError('File storage requires versioning.', 503);
    return { Key, VersionId };
  }
  function checkObject(object) {
    if (!object?.Key?.startsWith(prefix) || !object.VersionId) throw new FileError('File unavailable.', 404);
  }
  async function download(name, { object, sha, file, checksums }, start, end) {
    // Read entire checksum blocks, even for an unaligned MCP page. Older
    // revisions without block hashes keep their full-object verification.
    const ranged = start !== undefined && checksums?.length;
    const first = ranged ? Math.floor(start / blockBytes) * blockBytes : 0;
    const last = ranged ? Math.min(file.size, Math.ceil(end / blockBytes) * blockBytes) : 0;
    let bytes;
    if (local) {
      const row = ranged
        ? local.prepare('SELECT substr(bytes, ?, ?) AS bytes FROM library WHERE profile_id = ? AND key = ?')
          .get(first + 1, last - first, profileId, name)
        : local.prepare('SELECT bytes FROM library WHERE profile_id = ? AND key = ?').get(profileId, name);
      if (!row) throw new FileError('File unavailable.', 404);
      bytes = Buffer.from(row.bytes);
    } else {
      checkObject(object);
      const result = await storage.client.send(new GetObjectCommand({ Bucket: storage.bucket, ...object,
        ...(ranged && { Range: 'bytes=' + first + '-' + (last - 1) }) }));
      bytes = Buffer.from(await result.Body.transformToByteArray());
    }
    const mismatch = () => new FileError('The file checksum did not match.', 502);
    if (ranged) {
      if (bytes.length !== last - first) throw mismatch();
      for (let i = 0; i < bytes.length; i += blockBytes) {
        if (digest(bytes.subarray(i, i + blockBytes)) !== checksums[(first + i) / blockBytes]) throw mismatch();
      }
    } else if (digest(bytes) !== sha) throw mismatch();
    return start === undefined ? bytes : bytes.subarray(start - first, end - first);
  }
  async function purge(objects) {
    if (!objects.length || local) return;
    objects.forEach(checkObject);
    const response = await storage.client.send(new DeleteObjectsCommand({
      Bucket: storage.bucket, Delete: { Objects: objects, Quiet: true },
    }));
    if (response.Errors?.length) throw new FileError('Could not remove every file version. Cleanup will retry.', 503);
  }
  return { read, list, commit, upload, download, purge, allocation: delta => allocation(store, delta) };
}
