import { FileError } from './file-storage.js';
import { inlineRow, localMembership, hostedMembership } from './project-membership.js';
import { validGraphChanges } from './graph-storage.js';
import { changeGraph } from './memory-graph.js';
import { sameRevision } from './trash.js';
import { forgottenKey, historyId } from './organizer-rules.js';

export const stale = () => new FileError('The inbox or memory changed. Refresh and try again.', 409);
export const revision = ({ id, version, createdAt, graphVersion = 0 }) => ({ id, version, createdAt, graphVersion });

// Build the note writes, graph updates and their backlinks against one
// snapshot, then commit them together with the consumed inbox and receipts.
export function organizerWrites(store, profile, rows) {
  const index = new Map(rows.map(row => [row.id, row]));
  const added = new Set(), dirty = new Set(), keepers = new Map();
  const assignments = [], archived = [], corrections = new Map(), editors = new Map();
  async function authorize(editor) {
    if (corrections.size >= 3) return false;
    const grant = store.db
      ? store.db.prepare('SELECT created_at AS createdAt FROM grants WHERE id=? AND profile_id=? AND can_edit=1 AND auto_save=1 AND expires_at>? AND revoked_at IS NULL')
        .get(editor.id, profile, Date.now())
      : await store.remoteConnection(editor.id);
    if (!grant || grant.createdAt !== editor.createdAt || (!store.db && (grant.profileId !== profile || grant.permission !== 'edit' ||
      !grant.autoSave || grant.revokedAt || grant.expiresAt <= Date.now()))) return false;
    editors.set(editor.id, editor);
    return true;
  }
  const working = {
    assign: true,
    memory: (_, id) => inlineRow(index.get(id)),
    updateGraph(_, changes, auth, assignment) {
      if (changes.some(c => !dirty.has(c.id) && dirty.size >= 20)) return false;
      if (assignment) assignments.push(assignment.ref);
      for (const change of changes) {
        Object.assign(index.get(change.id), change);
        dirty.add(change.id);
      }
      return true;
    },
  };
  async function link(from, to, type) {
    if (type === 'part_of' && (from.links?.some(e => e.type === type && e.to === to.id) ||
        assignments.some(ref => ref.from === from.id && ref.to === to.id))) return false;
    const result = await changeGraph(working, profile, from.id, { action: 'link', from: from.id, to: to.id, type });
    return Boolean(result.ok && !result.unchanged);
  }
  async function archive(row, keeper) {
    archived.push(row);
    if (keeper) keepers.set(keeper.id, revision(keeper));
    const result = await changeGraph(working, profile, row.id, { action: 'status', status: 'archived' });
    if (!result.ok || result.unchanged) throw stale();
  }
  async function reverse(row, previous, restore) {
    if (previous) {
      const undone = await changeGraph(working, profile, row.id,
        { action: 'unlink', from: row.id, to: previous.id, type: 'supersedes' });
      if (!undone.ok || undone.unchanged) throw stale();
    }
    const result = await changeGraph(working, profile, row.id, { action: 'status', status: restore ? 'active' : 'archived' });
    if (!result.ok || result.unchanged) throw stale();
  }
  function create({ body, title, kind, provider, at }) {
    const id = historyId(profile, body);
    if (index.has(id) || added.size >= 12) throw stale();
    const row = { id, body, title, kind, createdAt: at, updatedAt: at, version: 1,
      source: 'agent', sourceLabel: provider + ' · Sync · Memory organizer' };
    index.set(id, row);
    added.add(id);
    return row;
  }
  const updated = () => [...dirty].map(id => inlineRow(index.get(id)));
  function committed(row) {
    return { ...revision(row), graphVersion: (row.graphVersion ?? 0) + Number(dirty.has(row.id)) };
  }
  function writes(requester) {
    if (store.db) return {
      local() {
        // A requested undo needs current edit rights, even if capture is off.
        if (requester) {
          const grant = store.grant(requester.hash, Date.now());
          if (grant?.id !== requester.connection.id || grant.profileId !== profile || grant.permission !== 'edit') throw stale();
        }
        for (const editor of editors.values()) {
          if (!store.db.prepare('SELECT 1 FROM grants WHERE id=? AND profile_id=? AND created_at=? AND can_edit=1 AND auto_save=1 AND expires_at>? AND revoked_at IS NULL')
            .get(editor.id, profile, editor.createdAt, Date.now())) throw stale();
        }
        const insert = store.db.prepare('INSERT OR IGNORE INTO library(profile_id,key,record) VALUES(?,?,?)');
        const lookup = store.db.prepare('SELECT 1 FROM library WHERE profile_id=? AND key=?');
        for (const id of added) {
          const row = index.get(id);
          if (lookup.get(profile, forgottenKey(profile, row.body)) ||
              !insert.run(profile, 'history-note#' + id, JSON.stringify({ id })).changes) throw stale();
          store.createMemory(profile, row, row.source, row.sourceLabel, row.createdAt, id);
        }
        if (!dirty.size) return;
        if (keepers.size) {
          const current = store.metadataRows(profile, keepers.keys());
          for (const [id, ref] of keepers) if (!sameRevision(current.get(id), ref)) throw stale();
        }
        if (!validGraphChanges(updated(), store.metadataRows(profile, dirty))) throw stale();
        for (const ref of assignments) localMembership(store, profile, ref);
        store.writeGraph(profile, updated());
      },
    };
    const hosted = assignments.flatMap(ref => hostedMembership(store, profile, ref));
    if (requester) hosted.push(store.connectionCheck(requester.connection));
    for (const editor of editors.values()) {
      const guard = store.connectionCheck({ id: editor.id, profileId: profile, permission: 'edit' });
      guard.ConditionCheck.ConditionExpression += ' AND autoSave = :enabled AND createdAt = :created';
      Object.assign(guard.ConditionCheck.ExpressionAttributeValues, { ':enabled': true, ':created': editor.createdAt });
      hosted.push(guard);
    }
    for (const [id, ref] of keepers) if (!dirty.has(id)) hosted.push(store.memoryCheck(profile, ref));
    for (const id of added) {
      const row = index.get(id);
      const prefix = 'LIBRARY#' + profile + '#';
      hosted.push(store.put(prefix + 'history-note#' + id, { id }),
        { ConditionCheck: { TableName: store.table, Key: store.key(prefix + forgottenKey(profile, row.body)),
          ConditionExpression: 'attribute_not_exists(sk)' } },
        store.put('MEMORY#' + profile + '#' + id, { ...row, ...(dirty.has(id) && { graphVersion: 1 }) }));
    }
    for (const row of updated()) if (!added.has(row.id)) hosted.push(store.graphWrite(profile, row));
    return { hosted };
  }
  return { index, added, link, archive, create, committed, writes, archived, corrections, authorize, reverse };
}
