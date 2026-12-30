import { z } from 'zod';
import { sensitive } from '../public/history-read.js';
import { candidate, priorCapture } from './auto-save.js';
import { id, memoryInput, relationship } from './contracts.js';
import { fileAccess, FileError, library, name, message } from './files.js';
import { digest, records } from './file-storage.js';
import { changeGraph } from './memory-graph.js';
import { stableId } from './workspace-records.js';
import { stageSync, unavailable } from './organizer-inbox.js';
import { captureReport, projectId, watcherStatus } from './capture.js';

const provider = z.enum(['Claude', 'ChatGPT', 'Claude Code', 'Codex', 'Markdown']);
const at = z.int().positive().max(8640000000000000).nullable();
const key = z.string().regex(/^[a-f0-9]{64}$/u);
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('capture-status') }), captureReport,
  z.strictObject({ action: z.literal('capture-process'), revision: z.uuid() }),
  z.strictObject({ action: z.literal('status'), mode: z.enum(['memories', 'conversations', 'files', 'inbox']) }),
  z.strictObject({ action: z.literal('inbox'), provider: provider.exclude(['Markdown']), key,
    revision: z.uuid().optional(), project: projectId.nullable().optional(),
    messages: z.array(z.strictObject({ key, at, text: message.shape.text })).min(1).max(20) }),
  z.strictObject({ action: z.literal('notes'), notes: z.array(memoryInput.extend({ provider, at })).min(1).max(20) }),
  relationship.extend({ action: z.literal('link') }),
  z.strictObject({ action: z.literal('file'), provider, at, name, mime: z.string().max(128),
    data: z.string().min(4).max(4 * 1024 * 1024), memoryIds: z.array(id).max(12) }),
  z.strictObject({ action: z.literal('messages'), provider, key, title: z.string().trim().min(1).max(120),
    messages: z.array(message.extend({ role: z.enum(['user', 'assistant']), key, at,
      text: z.string().min(1).max(8000).refine(value => Boolean(value.trim())) })).min(1).max(20) }),
]);

function requireAccess(ok) {
  if (!ok) throw new FileError('Check the connection, profile and write permissions.', 403);
}
const date = value => Math.min(Date.now(), value ?? Date.now());
const label = (origin, grant) => origin + (grant ? ' · Sync · ' + grant.label : ' · History import');
const normalize = text => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const changed = () => new FileError('The workspace changed during import. Retry to continue.', 409);

// Receipts and notes commit together. A repeat cannot replace an edited note
// or recreate a deleted one, even if the helper lost its local checkpoints.
async function saveNotes(store, profile, inputs, grant) {
  if (grant) requireAccess(inputs.every(n => !sensitive(n.title) && !sensitive(n.body)));
  const db = records(store, profile);
  const proposed = inputs.map(n => stableId(['history', profile, normalize(n.body)]));
  const receipt = id => 'history-note#' + id;
  const seen = await Promise.all(proposed.map(id => db.read(receipt(id))));
  const existing = new Map(), subjects = new Map();
  function remember(row) {
    existing.set(normalize(row.body), row.id);
    const entry = candidate(row.body);
    if (entry) {
      if (!subjects.has(entry.subject)) subjects.set(entry.subject, []);
      subjects.get(entry.subject).push(row);
    }
  }
  if (seen.every(Boolean)) {
    // A retry generally needs only the already linked notes.
    const ids = [...new Set(seen.map(r => r.id))];
    const rows = store.graphRows ? await store.graphRows(profile, ids) : ids.map(id => store.memory(profile, id));
    for (const row of rows) if (row) remember(row);
  } else if (store.db) {
    for (const row of store.db.prepare('SELECT id, body FROM memories WHERE profile_id=?')
      .iterate(profile)) remember(row);
  } else {
    for (const row of await store.importIndex(profile)) remember(row);
  }
  const create = [], receipts = new Map();
  const ids = inputs.map(({ provider, at, ...note }, i) => {
    const id = proposed[i];
    const prior = existing.get(normalize(note.body));
    if (seen[i]) return prior === seen[i].id ? prior : null;
    if (prior) {
      receipts.set(receipt(id), prior);
      return prior;
    }
    if (grant) {
      const entry = candidate(note.body);
      const match = entry && priorCapture(entry, subjects.get(entry.subject) ?? []);
      if (match) return match.status === 'duplicate' ? match.id : null;
    }
    const createdAt = date(at);
    const row = { ...note, id, createdAt, updatedAt: createdAt, version: 1, source: grant ? 'agent' : 'user',
      sourceLabel: label(provider, grant) };
    create.push(row);
    receipts.set(receipt(id), id);
    remember(row);
    return id;
  });
  if (receipts.size && store.db) {
    store.transaction(() => {
      // The SQLite schema stores edit grants as write plus can_edit.
      if (grant) requireAccess(store.db.prepare("SELECT 1 FROM grants WHERE id=? AND profile_id=? AND permission='write' AND revoked_at IS NULL AND expires_at>? AND profile_id IN (SELECT id FROM profiles WHERE archived_at IS NULL)")
        .get(grant.id, profile, Date.now()));
      const insert = store.db.prepare('INSERT OR IGNORE INTO library(profile_id,key,record) VALUES(?,?,?)');
      for (const [key, id] of receipts) if (!insert.run(profile, key, JSON.stringify({ id })).changes) throw changed();
      for (const row of create) store.createMemory(profile, row, row.source, row.sourceLabel, row.createdAt, row.id);
    });
  } else if (receipts.size) {
    const writes = grant ? [store.connectionCheck(grant)] : [];
    for (const [key, id] of receipts) writes.push(store.put('LIBRARY#' + profile + '#' + key, { id }));
    for (const row of create) writes.push(store.put('MEMORY#' + profile + '#' + row.id, row));
    if (!await store.transact(writes)) throw changed();
  }
  return { ids, added: create.length };
}

export async function historyImport(store, profile, input, grant) {
  const parsed = request.safeParse(input);
  if (!parsed.success) throw new FileError('Check the history format and selected items.');
  const op = parsed.data;
  const scope = profile.id;
  if (grant) requireAccess(grant.profileId === scope && ['write', 'edit'].includes(grant.permission));
  if (op.action.startsWith('capture-')) return watcherStatus(store, grant, op);
  if (grant?.managedCapture) requireAccess(op.action === 'inbox');
  else if (op.action === 'inbox') requireAccess(op.revision === undefined && op.project === undefined);
  if (op.action === 'status') {
    const files = grant ? await fileAccess(store, grant) : Boolean(store.db || store.fileStorage);
    requireAccess(op.mode === 'memories' || files);
    if (op.mode === 'inbox' && !(await records(store, scope).read('organizer'))?.enabled) throw unavailable();
    return { profileId: scope, name: profile.name, permission: grant?.permission ?? 'edit', connectionId: grant?.id, files };
  }
  if (op.action === 'notes') {
    if (grant) {
      requireAccess(op.notes.every(n => !sensitive(n.title) && !sensitive(n.body)));
      const staged = await stageSync(store, scope, op, grant);
      if (staged) return staged;
    }
    return saveNotes(store, scope, op.notes, grant);
  }
  if (op.action === 'link') {
    requireAccess(!grant);
    const result = await changeGraph(store, scope, op.from, op);
    if (!result.ok) throw new FileError(result.error, result.code);
    return { added: result.unchanged ? 0 : 1 };
  }
  if (grant && !grant.managedCapture) requireAccess(await fileAccess(store, grant));
  if (op.action === 'inbox') {
    requireAccess(grant);
    return stageSync(store, scope, op, grant);
  }
  const api = library(store, scope, label(op.provider, grant), grant);
  if (op.action === 'file') {
    const { name, mime, data, memoryIds } = op;
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== data) throw new FileError('Invalid history attachment.');
    if (grant) {
      const text = bytes.toString('utf8');
      requireAccess(bytes.length <= 65536 && !text.includes('\ufffd') && !text.includes('\0') && !sensitive(name) && !sensitive(text));
    }
    const marker = 'history-file#' + digest(JSON.stringify([name, digest(bytes)]));
    return api.importFile({ name, mime, data, memoryIds }, marker, date(op.at));
  }
  if (grant) requireAccess(!sensitive(op.title) && op.messages.every(m => !sensitive(m.text)));
  const messages = op.messages.map(({ key, at, ...m }) => ({ ...m, createdAt: date(at),
    id: stableId([scope, op.provider, op.key, key]) }));
  return api.importMessages(op.title, 'history-thread#' + op.key + '#', messages);
}
