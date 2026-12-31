import { paginateQuery } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { excludedChat, extractHistory, parseHistory, sensitive } from '../public/history-read.js';
import { digest, FileError, records } from './file-storage.js';
import { enqueue, organizerState, unavailable } from './organizer-inbox.js';
import { forgottenKeys, safeText } from './organizer-rules.js';
import { stableId } from './workspace-records.js';

// Only the profile owner's organizer endpoint accepts this request. The
// browser cannot submit its own quotes, object paths, roles or timestamps.
export const historyRequest = z.strictObject({
  action: z.literal('history'),
  source: z.enum(['conversations', 'archives']),
  preview: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});

const provider = /^(Codex|Claude Code|Claude) · (?:History import$|Sync · .+)/u;
const archiveName = /^(Codex|Claude Code|Claude)[ _-]+(?:history|session|export)(?:[ _.-].*)?\.(?:txt|jsonl|ndjson|json)$/iu;
const live = file => file && (!file.expiresAt || file.expiresAt > Date.now());
const eligible = text => typeof text === 'string' && text.length <= 8000 && safeText(text);
const stale = () => new FileError('History changed. Preview the current messages again.', 409);

// Deletions leave only opaque library keys. Fetch that profile's keys in
// one paginated query instead of making a read per sentence or excerpt.
export async function forgottenClaims(store, profile) {
  const prefix = 'organizer-forgot#';
  const keys = new Set();
  if (store.db) {
    const rows = store.db.prepare('SELECT key FROM library WHERE profile_id = ? AND key >= ? AND key < ?');
    for (const row of rows.iterate(profile, prefix, prefix + '\uffff')) keys.add(row.key);
  } else {
    const scope = 'LIBRARY#' + profile + '#';
    const pages = paginateQuery({ client: store.client }, {
      TableName: store.table, ConsistentRead: true, ProjectionExpression: 'sk',
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': store.pk, ':prefix': scope + prefix },
    });
    for await (const page of pages) for (const item of page.Items ?? []) keys.add(item.sk.slice(scope.length));
  }
  if (!keys.size) return () => false;
  const forgotten = body => forgottenKeys(profile, body).some(key => keys.has(key));
  // Withhold the whole turn rather than sending partial context. Match
  // both verbatim model quotes and the rule extractor's cleaned excerpts.
  return text => forgotten(text) || text.split(/(?<=[.!?])\s+|[\r\n]+/u).some(forgotten) ||
    extractHistory([{ messages: [{ role: 'user', text }] }]).notes.some(note => forgotten(note.body));
}

export async function currentArchive(db, archive) {
  const file = await db.read('file#' + archive.id);
  return Boolean(live(file) && file.version === archive.version);
}

// The general .txt importer treats prose as user notes. Never do this for
// transcripts: every nonblank line must explicitly identify its speaker.
// Skip the entire archive if a continuation or ambiguous role is present.
function transcript(text, fallback) {
  const messages = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const match = /^(?:\[([\dT:.+Z-]+)\]\s*)?(user|human|assistant|system|tool):[ \t]+(.+)$/iu.exec(line);
    if (!match) return [];
    const at = match[1] ? Date.parse(match[1]) : fallback;
    if (!Number.isFinite(at) || at <= 0) return [];
    if (/^(user|human)$/iu.test(match[2])) messages.push({ role: 'user', text: match[3], at });
  }
  return excludedChat(messages) ? [] : messages;
}

async function archiveTurns(db, file) {
  if (file.size > 512 * 1024) return [];
  const key = 'revision#' + file.id + '#' + file.version;
  const revision = await db.read(key);
  if (!revision || revision.file.version !== file.version || revision.file.id !== file.id) throw stale();
  const bytes = await db.download(key, revision);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/\.txt$/iu.test(file.name) && !text.trimStart().startsWith('{')) return transcript(text, file.createdAt);
    const sessions = parseHistory(file.name.replace(/\.txt$/iu, '.jsonl'), text);
    return sessions.filter(thread => !sensitive(thread.title) &&
      thread.provider.toLowerCase() === archiveName.exec(file.name)[1].toLowerCase())
      .flatMap(thread => thread.messages.filter(m => m.role === 'user' && !m.files.length));
  } catch {
    // Do not echo parse errors or fall back to extracting arbitrary prose.
    return [];
  }
}

export async function revisitHistory(store, profile, { source, preview }) {
  const db = records(store, profile);
  const { config, state } = await organizerState(db);
  if (!config.enabled) throw unavailable();
  const [receipts, inbox, forgotten] = await Promise.all([
    db.list('organizer-revisit#'), db.list('organizer-inbox#'), forgottenClaims(store, profile),
  ]);
  const seen = new Set([...receipts.flatMap(r => r.ids), ...inbox.flatMap(page => page.messages.map(m => m.id))]);
  const selected = [];
  const stats = { source, sources: 0, excluded: 0, duplicates: 0, unsupported: 0, remaining: 0 };
  // Never retain an unbounded copy of a profile's files. One confirmation
  // stages at most 120 messages and 512 KiB of excerpts.
  let bytes = 0;
  function include(item, text) {
    if (!eligible(text) || forgotten(text)) { stats.excluded++; return; }
    if (seen.has(item.id)) { stats.duplicates++; return; }
    seen.add(item.id);
    const size = Buffer.byteLength(JSON.stringify(item));
    if (selected.length >= 120 || bytes + size > 512 * 1024) { stats.remaining++; return; }
    bytes += size;
    selected.push(item);
  }
  if (source === 'conversations') {
    for (const thread of await db.list('thread#')) {
      const label = provider.exec(thread.source)?.[1];
      if (!label || sensitive(thread.title) || excludedChat(thread.messages)) continue;
      stats.sources++;
      for (const m of thread.messages) {
        if (m.role !== 'user' || provider.exec(m.source)?.[1] !== label) continue;
        include({ id: m.id, thread: thread.id, at: m.createdAt, provider: label }, m.text);
      }
    }
  } else {
    if (!store.db && !store.fileStorage) throw new FileError('File storage is not configured.', 503);
    const files = (await db.list('file#')).filter(f => live(f) && archiveName.test(f.name) && !sensitive(f.name));
    for (let i = 0; i < files.length; i += 4) {
      const page = files.slice(i, i + 4);
      const turns = await Promise.all(page.map(file => archiveTurns(db, file)));
      for (const [index, file] of page.entries()) {
        if (!turns[index].length) { stats.unsupported++; continue; }
        stats.sources++;
        const archive = { id: file.id, version: file.version };
        for (const { text, at } of turns[index]) {
          const id = stableId([profile, 'history-archive', text.trim()]);
          include({ id, archive, at: at && at <= Date.now() ? at : file.createdAt,
            provider: archiveName.exec(file.name)[1], text }, text);
        }
      }
    }
  }
  // Bind consent to the exact server-side selection, scope, settings and
  // file revisions. Concurrent updates during staging also fail the commit.
  const key = digest(JSON.stringify([profile, source, state.generation, selected]));
  if (!preview) return { ...stats, preview: key, eligible: selected.length, model: config.model };
  if (key !== preview || !selected.length) throw stale();
  const { added, changes } = await enqueue(db, config, selected);
  changes.push(['organizer-revisit#' + key, { ids: selected.map(item => item.id) }]);
  await db.commit(state, changes);
  return { added };
}
