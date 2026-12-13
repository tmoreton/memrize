import { randomUUID } from 'node:crypto';
import { GetCommand } from '@aws-sdk/lib-dynamodb';

const initialized = new WeakSet();

// Only team records can be addressed here. The synthetic team partition is
// disjoint from every authenticated subject, including a subject with this UUID.
export const workspaceKey = id => ({ pk: 'USER#TEAM#' + id, sk: 'STATE' });
export const snapshotKey = (teamId, id) => ({ pk: 'USER#TEAM#' + teamId, sk: 'SNAPSHOT#' + id });
export const indexKey = userId => ({ pk: 'USER#' + userId, sk: 'TEAM_INDEX' });
export const activityKey = (userId, profileId) => ({ pk: 'USER#' + userId, sk: 'ACTIVITY#' + profileId });

export function teamRecords(store) {
  const db = store.db;
  if (db && !initialized.has(db)) {
    db.exec('CREATE TABLE IF NOT EXISTS team_records (pk TEXT, sk TEXT, generation TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (pk, sk)) WITHOUT ROWID');
    initialized.add(db);
  }
  const get = db?.prepare('SELECT generation, value FROM team_records WHERE pk = ? AND sk = ?');
  async function read(key) {
    const row = db ? get.get(key.pk, key.sk) : (await store.client.send(new GetCommand({
      TableName: store.table, Key: key, ConsistentRead: true,
    }))).Item;
    return { key, generation: row?.generation, value: row && JSON.parse(row.value) };
  }

  // Compare the generations of the ACL and every changed membership index
  // in the same transaction. A stale writer cannot undo a revocation.
  async function commit(rows) {
    if (db) return store.transaction(() => {
      for (const { key, generation } of rows) {
        if (get.get(key.pk, key.sk)?.generation !== generation) return false;
      }
      const put = db.prepare('INSERT OR REPLACE INTO team_records (pk,sk,generation,value) VALUES (?,?,?,?)');
      const remove = db.prepare('DELETE FROM team_records WHERE pk = ? AND sk = ?');
      for (const { key, value } of rows) {
        if (value === undefined) remove.run(key.pk, key.sk);
        else put.run(key.pk, key.sk, randomUUID(), JSON.stringify(value));
      }
      return true;
    });
    return store.transact(rows.map(({ key, generation, value }) => {
      const target = { TableName: store.table, ...(generation
        ? { ConditionExpression: '#gen = :g', ExpressionAttributeNames: { '#gen': 'generation' }, ExpressionAttributeValues: { ':g': generation } }
        : { ConditionExpression: 'attribute_not_exists(sk)' }) };
      return value === undefined ? { Delete: { ...target, Key: key } }
        : { Put: { ...target, Item: { ...key, generation: randomUUID(), value: JSON.stringify(value) } } };
    }));
  }
  return { read, commit };
}
