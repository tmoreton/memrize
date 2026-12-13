import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

export class FileError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const conflict = () => new FileError('The library changed. Refresh and try again.', 409);
const disabled = () => new FileError('This connection cannot change the file library.', 403);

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
  async function commit(state, changes, connection) {
    const generation = randomUUID();
    const rows = [...changes, ['state', { ...state, generation }]];
    if (local) return store.transaction(() => {
      if (read('state')?.generation !== state.generation) throw conflict();
      if (connection && (!read('access#' + connection.id) ||
          !local.prepare('SELECT id FROM grants WHERE profile_id = ? AND id = ? AND revoked_at IS NULL AND expires_at > ?')
            .get(profileId, connection.id, Date.now()))) throw disabled();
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
    if (!await store.transact(operations)) throw conflict();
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
  async function download(name, { object, sha }) {
    let bytes;
    if (local) {
      const row = local.prepare('SELECT bytes FROM library WHERE profile_id = ? AND key = ?').get(profileId, name);
      if (!row) throw new FileError('File unavailable.', 404);
      bytes = Buffer.from(row.bytes);
    } else {
      checkObject(object);
      const result = await storage.client.send(new GetObjectCommand({ Bucket: storage.bucket, ...object }));
      bytes = Buffer.from(await result.Body.transformToByteArray());
    }
    if (digest(bytes) !== sha) throw new FileError('The file checksum did not match.', 502);
    return bytes;
  }
  async function purge(objects) {
    if (!objects.length || local) return;
    objects.forEach(checkObject);
    const response = await storage.client.send(new DeleteObjectsCommand({
      Bucket: storage.bucket, Delete: { Objects: objects, Quiet: true },
    }));
    if (response.Errors?.length) throw new FileError('Could not remove every file version. Cleanup will retry.', 503);
  }
  return { read, list, commit, upload, download, purge };
}
