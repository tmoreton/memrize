// Project membership has its own profile-scoped index. Unlike ordinary graph
// edges it never increases the size of the project note or its delete transaction.
// Bind both ends to a lifetime so a reused capture ID cannot inherit an old link.
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { records } from './file-storage.js';

const key = (to, from) => 'members#' + to + '#' + from;
const parentKey = (from, to) => 'parents#' + from + '#' + to;
const keys = ref => [key(ref.to, ref.from), parentKey(ref.from, ref.to)];
export const membership = (member, project, at = Date.now()) => ({
  from: member.id, to: project.id, memberCreated: member.createdAt, projectCreated: project.createdAt, at,
});
export const belongs = (ref, member, project) => member && project && ref.from === member.id && ref.to === project.id
  && member.createdAt === ref.memberCreated && project.createdAt === ref.projectCreated;
export const asEdge = ({ from, to }) => ({ from, to, type: 'part_of' });

export function localMembership(store, profile, ref, remove = false) {
  for (const name of keys(ref)) {
    if (remove) store.db.prepare('DELETE FROM library WHERE profile_id=? AND key=?').run(profile, name);
    else store.db.prepare('INSERT OR REPLACE INTO library(profile_id,key,record) VALUES(?,?,?)')
      .run(profile, name, JSON.stringify(ref));
  }
}

// Write both indexes atomically alongside the endpoint revisions and grant.
export function hostedMembership(store, profile, ref, remove = false) {
  return keys(ref).map(name => {
    const target = { TableName: store.table, Key: store.key('LIBRARY#' + profile + '#' + name) };
    return remove ? { Delete: target } : { Put: { TableName: store.table, Item: { ...target.Key, ...ref } } };
  });
}

export async function memberships(store, profile, id, { parents = false, ids } = {}) {
  // A handoff rechecks at most three exact IDs. Avoid reading the project list.
  if (id && ids && (store.db || store.read)) {
    const db = records(store, profile);
    const selected = await Promise.all(ids.filter(member => member !== id).map(member => db.read(key(id, member))));
    return selected.filter(ref => ref?.to === id && ids.includes(ref.from));
  }
  const name = (parents ? 'parents#' : 'members#') + (id ? id + '#' : '');
  if (store.db) return records(store, profile).list(name);
  if (!store.client) return [];
  const rows = [];
  let cursor;
  do {
    const page = await store.client.send(new QueryCommand({
      TableName: store.table, ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': store.pk, ':prefix': 'LIBRARY#' + profile + '#' + name },
      ExclusiveStartKey: cursor,
    }));
    for (const row of page.Items ?? []) {
      const expected = parents ? parentKey(row.from, row.to) : key(row.to, row.from);
      if (row.pk === store.pk && row.sk === 'LIBRARY#' + profile + '#' + expected && expected.startsWith(name)) rows.push(row);
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return rows;
}

export async function currentMembership(store, profile, member, project) {
  if (!store.db && !store.read) return false;
  const ref = await records(store, profile).read(key(project.id, member.id));
  return Boolean(ref && belongs(ref, member, project));
}

// The organizer compares all rows, but must never write projected edges
// back to ordinary graph storage on its next pass.
const projected = new WeakSet();
export function inlineRow(row) {
  if (!row?.links?.some(edge => projected.has(edge))) return row;
  return { ...row, links: row.links.filter(edge => !projected.has(edge)) };
}

export function joinedRows(items, refs) {
  const byId = new Map(items.map(row => [row.id, row]));
  for (const ref of refs) {
    const member = byId.get(ref.from), project = byId.get(ref.to);
    if (!belongs(ref, member, project)) continue;
    const edge = asEdge(ref);
    projected.add(edge);
    (member.links ??= []).push(edge);
    (project.links ??= []).push(edge);
  }
  return items;
}

// Reconstruct reciprocal edges for graph views, portable exports and backups.
// Raw storage snapshots remain bounded and are the only inputs to graph writes.
export async function projectPage(store, profile, page, { parentsOnly = false } = {}) {
  if (!page.items.length) return page;
  const items = new Map(page.items.map(item => [item.id, item]));
  // Small lookups and prompt follow-ups only read the requested IDs.
  // A full graph page can share one paginated read of the forward index.
  const refs = items.size > 5 ? await memberships(store, profile)
    : (await Promise.all([...items.keys()].flatMap(id => [
      memberships(store, profile, id, { parents: true }), ...(!parentsOnly ? [memberships(store, profile, id)] : []),
    ]))).flat();
  const nearby = new Map();
  for (const ref of refs) {
    if (items.has(ref.from) || (!parentsOnly && items.has(ref.to))) nearby.set(key(ref.to, ref.from), ref);
  }
  if (!nearby.size) return page;
  const endpoints = new Set();
  for (const ref of nearby.values()) {
    if (items.get(ref.from)?.createdAt == null) endpoints.add(ref.from);
    if (items.get(ref.to)?.createdAt == null) endpoints.add(ref.to);
  }
  const extras = !endpoints.size ? new Map() : store.db
    ? store.metadataRows(profile, endpoints) : await store.memoryLifetimes(profile, [...endpoints]);
  const row = id => extras.get(id) ?? items.get(id);
  const existing = new Map(page.items.map(item => [item.id, new Set((item.links ?? [])
    .filter(edge => edge.type === 'part_of').map(edge => key(edge.to, edge.from)))]));
  for (const [name, ref] of nearby) {
    if (!belongs(ref, row(ref.from), row(ref.to))) continue;
    for (const id of [ref.from, ref.to]) {
      const item = items.get(id);
      if (!item || existing.get(id).has(name)) continue;
      (item.links ??= []).push(asEdge(ref));
    }
  }
  return page;
}
