import { randomUUID } from 'node:crypto';
import { candidate } from './auto-save.js';
import { excludesMemory, sensitive } from '../public/history-read.js';
import { includesThread, processesHistory, providers } from '../public/capture-scope.js';
import { FileError, records } from './file-storage.js';
import { stableId } from './workspace-records.js';

export const day = 86_400_000;
export const inboxKey = id => 'organizer-inbox#' + id;
export const registryKey = (userId, profileId) => ({ pk: 'CONSOLIDATION', sk: userId + '#' + profileId });
export const messageCount = config => config.queue.reduce((n, page) => n + page.count, 0);
export const unavailable = () => new FileError('Enable the memory organizer for this profile first.', 409);

// New profiles default to capture at approval. A saved Off choice takes
// precedence. A default never authorizes reading history or calling a model.
export const captureByDefault = saved => !saved || saved.enabled === true;

export async function organizerState(db) {
  // All changes use the file library's generation guard, including settings
  // changes during extraction and messages appended during a run.
  const state = await db.read('state') ?? { usedBytes: 0, fileCount: 0, threadBytes: 0, threadCount: 0, retentionDays: 0 };
  const saved = await db.read('organizer');
  const config = saved ?? {
    enabled: false, model: false, retentionDays: 7, queue: [], suggestions: [], recent: [], lastRun: null,
  };
  return { state, config, captureDefault: captureByDefault(saved) };
}

export async function captureState(db, config, grant) {
  const [record, access] = await Promise.all([db.read('capture#' + grant.id), db.read('access#' + grant.id)]);
  if (!record || record.createdAt !== grant.createdAt) throw new FileError('Check the capture connection.', 403);
  const files = access?.createdAt === grant.createdAt && access.permission === grant.permission;
  // A legacy file-backed watcher must still stop on file revocation.
  const independent = record.requiresFiles === false;
  const active = Boolean((independent || files) && processesHistory(config) && grant.autoSave && grant.permission === 'edit');
  const since = Math.max(record.since, config.enabledAt > grant.createdAt ? config.enabledAt : 0, independent ? 0 : access?.enabledAt ?? 0);
  const choice = record.scope[record.client === 'codex' ? 'Codex' : 'Claude Code'];
  // MCP statements have no verifiable working directory. Only the local
  // watcher can submit a capture for a restricted set of chats.
  return { record, active, files, since, direct: active && choice.projects === 'all' && choice.projectless };
}

// Called only after captureState and scope/revision checks. The library
// generation guards the capture and file settings, and this guard protects
// the grant in the same transaction without granting any file access.
export function commitWatcher(store, db, state, changes, grant) {
  const guard = !store.db && store.connectionCheck(grant);
  if (guard) {
    guard.ConditionCheck.ConditionExpression += ' AND autoSave = :on AND managedCapture = :on AND createdAt = :created';
    Object.assign(guard.ConditionCheck.ExpressionAttributeValues, { ':on': true, ':created': grant.createdAt });
  }
  return db.commit(state, changes, undefined, undefined, {
    hosted: [guard],
    local() {
      if (!store.db.prepare(`SELECT 1 FROM grants WHERE id=? AND profile_id=? AND created_at=? AND permission='write'
        AND can_edit=1 AND auto_save=1 AND revoked_at IS NULL AND expires_at>?`)
        .get(grant.id, grant.profileId, grant.createdAt, Date.now())) throw new FileError('Check the capture connection.', 403);
    },
  });
}

export function expire(config, now = Date.now()) {
  const cutoff = now - config.retentionDays * day;
  const changes = [];
  config.queue = config.queue.filter(page => {
    if (config.enabled && page.at > cutoff) return true;
    changes.push([inboxKey(page.id)]);
    return false;
  });
  config.suggestions = config.suggestions.filter(s => config.enabled && (!s.note || s.note.received > cutoff));
  return changes;
}

// Only unsaved inbox messages need text. Saved conversations use references
// so deleting a thread also removes the source of any unprocessed evidence.
export async function enqueue(db, config, messages) {
  const changes = expire(config);
  const last = config.queue.at(-1);
  const now = Date.now();
  let page = last && now - last.at < 3600000 && last.count < 150 ? last : null;
  let items = page ? (await db.read(inboxKey(page.id)))?.messages : [];
  if (!items) throw new FileError('The inbox changed. Retry sync.', 409);
  const seen = new Set(items.map(item => item.id));
  const writes = new Map();
  let bytes = Buffer.byteLength(JSON.stringify(items)), added = 0;
  for (const item of messages) {
    if (seen.has(item.id)) continue;
    const length = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (!page || items.length >= 150 || bytes + length > 160 * 1024) {
      page = { id: randomUUID(), at: now, count: 0 };
      config.queue.push(page);
      if (config.queue.length > 60) throw new FileError('The organizer inbox is full. Run the organizer and retry sync.', 409);
      items = [];
      bytes = 2;
    }
    seen.add(item.id);
    items.push(item);
    bytes += length;
    page.count++;
    added++;
    writes.set(inboxKey(page.id), { messages: items });
  }
  return { added, changes: [...changes, ...writes, ['organizer', config]] };
}

export async function stageConversation(db, thread, messages) {
  const config = await db.read('organizer');
  if (!config?.enabled) return [];
  const items = messages.filter(m => m.role === 'user' && !sensitive(m.text))
    .map(m => ({ id: m.id, thread, at: m.createdAt, provider: 'Conversation' }));
  return items.length ? (await enqueue(db, config, items)).changes : [];
}

// A notes-only connection may stage its already approved excerpts but
// cannot upload conversations. Never let a grant control consent or scope.
export async function stageSync(store, profile, op, grant, request) {
  const db = records(store, profile);
  const { state, config, captureDefault } = await organizerState(db);
  const capture = op.action === 'capture';
  if (grant?.managedCapture) {
    const { record, active, direct, since, files } = await captureState(db, config, grant);
    if (record.requiresFiles !== false && !files) throw new FileError('File access is disabled.', 403);
    if (capture && !direct) throw new FileError('Automatic capture is restricted to the selected chats.', 403);
    if (!capture && (!active || op.action !== 'inbox' || op.revision !== record.revision ||
      !providers.includes(op.provider) || !includesThread(record.scope[op.provider], op.project) ||
      since && op.messages.some(m => !m.at || m.at < since))) throw new FileError('Refresh capture settings.', 409);
  }
  const projectCapture = capture && !!candidate(op.notes[0]?.body)?.projectType;
  const notes = capture || op.action === 'notes';
  if (!config.enabled) {
    if (capture && !captureDefault) throw unavailable();
    if (notes) return null;
    throw unavailable();
  }
  if (op.action === 'inbox' && grant) {
    // Older watchers can still deliver the directive. Suppress the entire
    // delivery and later batches using only an opaque, grant-scoped receipt.
    const key = 'organizer-private#' + stableId([profile, grant.id, op.provider, op.key]);
    if (await db.read(key)) return { added: 0 };
    if (op.messages.some(m => excludesMemory(m.text))) {
      const changes = [[key, { excluded: true }]];
      if (grant.managedCapture) await commitWatcher(store, db, state, changes, grant);
      else await db.commit(state, changes, grant);
      return { added: 0 };
    }
  }
  const items = notes ? op.notes.map(n => ({
    text: n.body, provider: n.provider, at: n.at, id: stableId([profile, 'note', n.body]),
    ...(projectCapture && { projectCapture: true }),
    ...(capture && request && { delivery: request.delivery }),
  })) : op.messages.map(m => ({
    text: m.text, provider: op.provider, at: m.at, id: stableId([profile, op.provider, op.key, m.key]),
  }));
  if (items.some(m => sensitive(m.text))) throw new FileError('Remove private details before syncing.', 403);
  // Keep only opaque identifiers after consumption. A checkpoint reset
  // must not send previously discarded messages back to a model.
  for (const item of items) {
    // Never trust a transcript or imported note to grant correction rights.
    if (grant?.permission === 'edit' && grant.autoSave && (capture || grant.managedCapture && op.action === 'inbox')) {
      item.editor = { id: grant.id, createdAt: grant.createdAt };
    }
  }
  const unique = [...new Map(items.map(m => [m.id, m])).values()];
  const receipt = item => 'organizer-seen#' + item.id;
  const prior = await Promise.all(unique.map(item => db.read(receipt(item))));
  const incoming = unique.filter((item, i) => !prior[i]);
  for (const item of incoming) item.at = Math.min(Date.now(), item.at ?? Date.now());
  const { added, changes } = await enqueue(db, config, incoming);
  for (const item of incoming) changes.push([receipt(item), { seen: true }]);
  const guard = !store.db && notes && grant && store.connectionCheck(grant);
  if (guard && capture) {
    guard.ConditionCheck.ConditionExpression += ' AND autoSave = :enabled';
    guard.ConditionCheck.ExpressionAttributeValues[':enabled'] = true;
  }
  if (request && added) request.pageId = config.queue.at(-1).id;
  const outcome = { status: added ? 'pending' : 'skipped' };
  const check = notes && grant && {
    local() {
      const active = store.db.prepare("SELECT auto_save, can_edit FROM grants WHERE id=? AND profile_id=? AND permission='write' AND revoked_at IS NULL AND expires_at>?")
        .get(grant.id, profile, Date.now());
      if (!active || capture && !active.auto_save || projectCapture && !active.can_edit) throw new FileError('Check the connection.', 403);
      request?.local(outcome);
    },
    hosted: store.db ? [] : [guard, ...(request ? [request.hosted(outcome)] : [])],
  };
  if (!notes && grant?.managedCapture) await commitWatcher(store, db, state, changes, grant);
  else await db.commit(state, changes, notes ? undefined : grant, undefined, check || undefined);
  return notes ? { added: 0, staged: added, ids: items.map(() => null) } : { added };
}

export async function captureStatement(store, profile, statement, grant, request) {
  const entry = candidate(statement);
  const canSubmit = !entry?.projectType || grant?.permission === 'edit' && grant.autoSave && grant.profileId === profile;
  // Model extraction accepts user statements beyond the legacy pattern
  // list. Let the store acknowledge ineligible submissions as skipped so
  // clients with request IDs can recover the receipt after a lost reply.
  const config = !entry && await records(store, profile).read('organizer');
  if (!entry && !captureByDefault(config)) throw unavailable();
  const eligible = entry || config?.modelOnly && config.enabled && statement.trim() &&
    !excludesMemory(statement) && !sensitive(statement);
  const provider = !grant ? 'ChatGPT' : grant.client === 'codex' ? 'Codex' : grant.client === 'claude' ? 'Claude Code' : 'Agent';
  const staged = canSubmit && eligible && await stageSync(store, profile, {
    action: 'capture', notes: [{ body: statement, provider }],
  }, grant, request);
  if (staged) return { status: staged.staged ? 'pending' : 'skipped' };
  return store.autoSave(profile, statement, grant?.label ?? 'ChatGPT', grant, request);
}
