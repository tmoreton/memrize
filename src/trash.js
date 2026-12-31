import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { id, editInput } from './contracts.js';
import { FileError } from './file-storage.js';
import { neighborIds } from './graph-storage.js';

export const deletion = z.strictObject({
  version: editInput.shape.version, createdAt: z.number().int(), graphVersion: z.number().int().nonnegative(),
  permanent: z.boolean().optional(), forget: z.literal(true).optional(),
  previous: z.strictObject({ id, createdAt: z.number().int(), version: z.literal(1), graphVersion: z.literal(1) }).optional(),
}).refine(input => !(input.permanent && input.forget) && (!input.previous || input.forget));
export const trashAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('retention'), days: z.union([z.literal(7), z.literal(30), z.literal(90)]) }),
  z.strictObject({ action: z.enum(['restore', 'purge']),
    id: z.string().regex(/^\d{15}\.[\da-f-]{36}$/u).refine(value => id.safeParse(value.slice(16)).success) }),
]);

const prefix = profile => 'TRASH#' + profile + '#';
const missing = () => new FileError('This item expired or has already been removed.', 404);
const changed = () => new FileError('A memory with this ID already exists or changed. Refresh and try again.', 409);

export function sameRevision(row, expected) {
  return row && row.version === expected.version && row.createdAt === expected.createdAt &&
    (row.graphVersion ?? 0) === expected.graphVersion;
}

// Only an isolated, untouched automatic update can travel to Trash as a
// pair. Neither a user-supplied ID nor a manually created link is enough.
export function correctionPair(memory, previous) {
  const automatic = m => m?.version === 1 && m.graphVersion === 1 && m.source === 'agent' &&
    m.sourceLabel?.endsWith(' · Sync · Memory organizer') && m.links?.length === 1;
  return automatic(memory) && automatic(previous) && previous.status === 'superseded' &&
    (memory.status ?? 'active') === 'active' && memory.id !== previous.id &&
    [memory, previous].every(row => row.links[0].type === 'supersedes' &&
      row.links[0].from === memory.id && row.links[0].to === previous.id);
}

export function trashEntry(memory, peers, days, previous) {
  const deletedAt = Date.now();
  const neighbors = peers.map(({ id, version, createdAt, graphVersion = 0, status }) =>
    ({ id, version, createdAt, graphVersion: graphVersion + 1, status: status ?? 'active' }));
  const expiresAt = deletedAt + days * 86_400_000;
  return { id: String(expiresAt).padStart(15, '0') + '.' + randomUUID(), deletedAt, expiresAt, memory, neighbors, ...(previous && { previous }) };
}

async function retention(store, profile) {
  const row = store.db ? store.db.prepare('SELECT trash_days AS days FROM profiles WHERE id = ?').get(profile)
    : await store.read('TRASH_SETTINGS#' + profile);
  return row?.days ?? 30;
}

export async function removeMemory(store, profile, id, expected) {
  const days = expected.permanent ? 0 : await retention(store, profile);
  const result = await store.deleteMemory(profile, id, undefined, { expected, days });
  if (!result) throw new FileError('This memory changed. Reopen it before deleting.', 409);
  return days ? { id: result.id, expiresAt: result.expiresAt } : null;
}

function summary({ id, deletedAt, expiresAt, memory, previous }) {
  return { id, deletedAt, expiresAt, title: memory.title, kind: memory.kind, version: memory.version, ...(previous && { previousTitle: previous.title }) };
}

// An expiry-ordered key allows cleanup on dashboard visits without scanning
// live content. Restores independently check the deadline on every write.
export async function pruneTrash(store, profile) {
  if (store.db) {
    store.db.prepare('DELETE FROM memory_trash WHERE profile_id = ? AND expires <= ?').run(profile, Date.now());
    return;
  }
  const start = prefix(profile);
  const page = await store.client.send(new QueryCommand({
    TableName: store.table, Limit: 80, ProjectionExpression: '#id', ExpressionAttributeNames: { '#id': 'id' },
    KeyConditionExpression: 'pk = :pk AND sk BETWEEN :start AND :end',
    ExpressionAttributeValues: { ':pk': store.pk, ':start': start, ':end': start + String(Date.now()).padStart(15, '0') + '\uffff' },
  }));
  if (page.Items?.length) await store.transact(page.Items.map(row => discard(store, profile, row.id)));
}

export async function listTrash(store, profile) {
  const days = await retention(store, profile);
  let items;
  if (store.db) {
    await pruneTrash(store, profile);
    items = store.db.prepare('SELECT entry FROM memory_trash WHERE profile_id = ?').all(profile).map(row => summary(JSON.parse(row.entry)));
  } else {
    const rows = await store.readPrefix(prefix(profile), {
      ProjectionExpression: '#id, deletedAt, expiresAt, #m.#title, #m.#kind, #m.#v, #previous.#title',
      ExpressionAttributeNames: { '#id': 'id', '#m': 'memory', '#previous': 'previous', '#v': 'version', '#title': 'title', '#kind': 'kind' },
    });
    const now = Date.now();
    const expired = rows.filter(row => row.expiresAt <= now).slice(0, 80);
    if (expired.length) await store.transact(expired.map(row => discard(store, profile, row.id)));
    items = rows.filter(row => row.expiresAt > now).map(summary);
  }
  return { days, items: items.sort((a, b) => b.deletedAt - a.deletedAt) };
}

function discard(store, profile, id, live = false) {
  return { Delete: { TableName: store.table, Key: store.key(prefix(profile) + id),
    ...(live && { ConditionExpression: 'expiresAt > :now', ExpressionAttributeValues: { ':now': Date.now() } }) } };
}

// Only reinstate a relationship when the other end has not changed since
// removal. Do not re-activate a superseded fact if the newer note is gone.
function reconnect({ memory, neighbors, previous }, rows) {
  if (previous) {
    if (rows.has(previous.id)) throw changed();
    return { graph: { graphVersion: memory.graphVersion + 1, links: memory.links, status: 'active' }, updates: [], skipped: 0 };
  }
  const updates = [];
  const links = [];
  for (const before of neighbors) {
    const peer = rows.get(before.id);
    if (!sameRevision(peer, before)) continue;
    const edges = (memory.links ?? []).filter(edge => edge.from === peer.id || edge.to === peer.id);
    links.push(...edges);
    updates.push({ ...peer, status: before.status, links: [...(peer.links ?? []), ...edges] });
  }
  const skipped = (memory.links?.length ?? 0) - links.length;
  const status = skipped && ['superseded', 'conflicting'].includes(memory.status) ? 'archived' : memory.status ?? 'active';
  return { graph: { graphVersion: (memory.graphVersion ?? 0) + 1, status, links }, updates, skipped };
}

function localChange(store, profile, action, id) {
  return store.transaction(() => {
    const row = store.db.prepare('DELETE FROM memory_trash WHERE profile_id = ? AND id = ? AND expires > ? RETURNING entry')
      .get(profile, id, Date.now());
    if (!row) throw missing();
    if (action === 'purge') return { deleted: true };
    const entry = JSON.parse(row.entry);
    const m = entry.memory;
    if (store.memory(profile, m.id)) throw changed();
    const { graph, updates, skipped } = reconnect(entry, store.metadataRows(profile, neighborIds(m)));
    const restore = (m, graph) => store.db.prepare(`INSERT INTO memories
      (id, profile_id, title, body, kind, source, source_label, created_at, updated_at, version, history, edited_by, graph)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.id, profile, m.title, m.body, m.kind, m.source,
      m.source_label, m.createdAt, m.updated_at, m.version, m.history, m.edited_by, JSON.stringify(graph));
    restore(m, graph);
    if (entry.previous) {
      const { status, links, graphVersion } = entry.previous;
      restore(entry.previous, { status, links, graphVersion: graphVersion + 1 });
    }
    store.writeGraph(profile, updates);
    return { restored: m.id, skipped };
  });
}

export async function changeTrash(store, profile, { action, days, id }) {
  if (action === 'retention') {
    if (store.db) store.db.prepare('UPDATE profiles SET trash_days = ? WHERE id = ?').run(days, profile);
    else await store.transact([{ Put: { TableName: store.table, Item: { ...store.key('TRASH_SETTINGS#' + profile), days } } }]);
    return { days };
  }
  if (store.db) return localChange(store, profile, action, id);
  const entry = await store.read(prefix(profile) + id);
  if (!entry || entry.expiresAt <= Date.now()) throw missing();
  const remove = discard(store, profile, id, true);
  if (action === 'purge') {
    if (!await store.transact([remove])) throw missing();
    return { deleted: true };
  }
  const peers = await store.graphRows(profile, neighborIds(entry.memory));
  const { graph, updates, skipped } = reconnect(entry, new Map(peers.map(peer => [peer.id, peer])));
  const note = { ...entry.memory, ...graph };
  if (!await store.transact([remove, store.put('MEMORY#' + profile + '#' + note.id, note),
    ...(entry.previous ? [store.put('MEMORY#' + profile + '#' + entry.previous.id,
      { ...entry.previous, graphVersion: entry.previous.graphVersion + 1 })] : []),
    ...updates.map(row => store.graphWrite(profile, row))])) throw changed();
  return { restored: note.id, skipped };
}
