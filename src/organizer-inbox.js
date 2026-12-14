import { randomUUID } from 'node:crypto';
import { candidate } from './auto-save.js';
import { sensitive } from '../public/history-read.js';
import { FileError, records } from './file-storage.js';
import { stableId } from './workspace-records.js';

export const day = 86_400_000;
export const inboxKey = id => 'organizer-inbox#' + id;
export const registryKey = (userId, profileId) => ({ pk: 'CONSOLIDATION', sk: userId + '#' + profileId });
export const messageCount = config => config.queue.reduce((n, page) => n + page.count, 0);
export const unavailable = () => new FileError('Enable the memory organizer for this profile first.', 409);

export async function organizerState(db) {
  // All changes use the file library's generation guard, including settings
  // changes during extraction and messages appended during a run.
  const state = await db.read('state') ?? { usedBytes: 0, fileCount: 0, threadBytes: 0, threadCount: 0, retentionDays: 0 };
  const config = await db.read('organizer') ?? {
    enabled: false, model: false, retentionDays: 7, queue: [], suggestions: [], recent: [], lastRun: null,
  };
  return { state, config };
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
  const { state, config } = await organizerState(db);
  const capture = op.action === 'capture';
  const projectCapture = capture && !!candidate(op.notes[0]?.body)?.projectType;
  const notes = capture || op.action === 'notes';
  if (!config.enabled) {
    if (notes) return null;
    throw unavailable();
  }
  const items = notes ? op.notes.map(n => ({
    text: n.body, provider: n.provider, at: n.at, id: stableId([profile, 'note', n.body]),
    ...(projectCapture && { projectCapture: true }),
  })) : op.messages.map(m => ({
    text: m.text, provider: op.provider, at: m.at, id: stableId([profile, op.provider, op.key, m.key]),
  }));
  if (items.some(m => sensitive(m.text))) throw new FileError('Remove private details before syncing.', 403);
  // Keep only opaque identifiers after consumption. A checkpoint reset
  // must not send previously discarded messages back to a model.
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
  await db.commit(state, changes, notes ? undefined : grant, undefined, check || undefined);
  return notes ? { added: 0, staged: added, ids: items.map(() => null) } : { added };
}

export async function captureStatement(store, profile, statement, grant, request) {
  const entry = candidate(statement);
  if (entry?.projectType && (grant?.permission !== 'edit' || !grant.autoSave || grant.profileId !== profile)) return { status: 'skipped' };
  const staged = entry && await stageSync(store, profile, {
    action: 'capture', notes: [{ body: statement, provider: grant ? 'Agent' : 'ChatGPT' }],
  }, grant, request);
  if (staged) return { status: staged.staged ? 'pending' : 'skipped' };
  return store.autoSave(profile, statement, grant?.label ?? 'ChatGPT', grant, request);
}
