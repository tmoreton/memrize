import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id } from './contracts.js';
import { indexDocument, maxFileBytes, plainTextDocument, revisionBounds, searchDocuments } from './document-index.js';
import { accountStorage, digest, FileError, records } from './file-storage.js';
import { uploadSessions } from './file-uploads.js';
import { stageConversation } from './organizer-inbox.js';
import * as pages from './file-pages.js';

export { chunkBytes } from './file-uploads.js';
export { FileError, maxFileBytes };
const maxBytes = 100 * 1024 * 1024;
const version = z.number().int().positive().safe();
const memoryIds = z.array(id).max(12).transform(ids => [...new Set(ids)]);
const revision = { id: id.optional(), version: version.optional() };
const versioned = data => Boolean(data.id) === Boolean(data.version);
export const name = z.string().trim().min(1).max(180).refine(s => !/[\\/\p{Cc}\p{Cf}]/u.test(s) && !/^\.+$/u.test(s));
const fileFields = { ...revision, name, mime: z.string().max(128).optional(), memoryIds: memoryIds.optional() };
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const uploadInput = z.strictObject({ ...fileFields,
  size: z.number().int().positive().max(maxFileBytes), sha256: sha256.optional(),
}).refine(versioned);
const reindexInput = z.strictObject({ version,
  ocrPages: z.array(z.string().max(76800)).min(1).max(12).optional(), ocrTruncated: z.boolean().optional(),
}).refine(data => !data.ocrPages || data.ocrPages.join('\n\n').length <= 76800);
const fileInput = z.strictObject({
  ...fileFields,
  data: z.string().min(1).max(4 * 1024 * 1024),
}).refine(versioned);
export const message = z.strictObject({
  role: z.enum(['user', 'assistant', 'system', 'tool']), text: z.string().trim().min(1).max(8000),
  files: z.array(z.strictObject({ id, version, role: z.enum(['generated', 'referenced']) })).max(12).default([]),
  memoryIds: memoryIds.default([]),
});
const threadInput = z.strictObject({
  ...revision, title: z.string().trim().min(1).max(120), messages: z.array(message).min(1).max(100),
}).refine(versioned);
const settingsInput = z.union([z.strictObject({ id, enabled: z.boolean() }),
  z.strictObject({ retentionDays: z.union([z.literal(0), z.literal(30), z.literal(90), z.literal(365)]) })]);
const measure = value => Buffer.byteLength(JSON.stringify(value));
const newest = (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
const live = file => file && (!file.expiresAt || file.expiresAt > Date.now());
const revisionKey = (id, version) => 'revision#' + id + '#' + version;
function check(value, message, status) {
  if (!value) throw new FileError(message, status);
}
function parse(schema, input) {
  const result = schema.safeParse(input);
  const field = result.error?.issues[0]?.path[0];
  check(result.success, field ? 'Check the ' + field + ' field.' : 'Check the request fields and version.');
  return result.data;
}
const keyword = value => parse(z.string().trim().max(200), value).toLowerCase();
function checkVersion(row, expected) {
  check(row.version === expected, 'A newer version exists. Refresh and try again.', 409);
}

export async function fileAccess(store, connection) {
  if (!connection?.id || connection.client === 'kiro' || !(store.db || store.fileStorage)) return false;
  const record = await records(store, connection.profileId).read('access#' + connection.id);
  return Boolean(record && record.createdAt === connection.createdAt && record.permission === connection.permission);
}

export function library(store, profileId, source = 'Workspace', connection) {
  parse(id, profileId);
  check(store.db || store.fileStorage, 'File storage is not configured.', 503);
  const db = records(store, profileId);
  const state = async () => await db.read('state') ?? {
    usedBytes: 0, fileCount: 0, threadBytes: 0, threadCount: 0, retentionDays: 0,
  };
  async function current(id) {
    const file = await db.read('file#' + id);
    check(live(file), 'File not found in this profile.', 404);
    return file;
  }
  async function thread(id) {
    const row = await db.read('thread#' + id);
    check(row, 'Conversation not found in this profile.', 404);
    return row;
  }
  async function verifyMemories(ids) {
    const unique = [...new Set(ids)];
    check(unique.length <= 48, 'Link at most 48 distinct memories in one request.');
    for (let i = 0; i < unique.length; i += 6) {
      const memories = await Promise.all(unique.slice(i, i + 6).map(id => store.memory(profileId, id)));
      check(memories.every(Boolean), 'Choose memories from this profile.', 404);
    }
  }
  function requireWrite(edit = false) {
    if (!connection) return;
    check(connection.profileId === profileId && (connection.permission === 'edit' ||
      !edit && connection.permission === 'write'), 'Insufficient file access.', 403);
  }

  const uploads = uploadSessions({ db, state, connection, requireWrite, purge, check, parse, maxBytes, saveBytes });
  async function beginUpload(input) {
    const request = parse(uploadInput, input);
    requireWrite(Boolean(request.id));
    if (request.id) checkVersion(await current(request.id), request.version);
    if (request.memoryIds) await verifyMemories(request.memoryIds);
    return uploads.begin(request);
  }
  async function releaseUpload(uploadId, changes) {
    const receipt = uploads.release(await uploads.session(uploadId), changes);
    return async () => {
      if (receipt.objects.length) await purge(receipt).catch(() => {});
    };
  }
  async function saveFile(input, sync) {
    // Only an internal connector can supply sync metadata or a decoded buffer.
    if (sync && Buffer.isBuffer(input.data)) {
      const { data, ...fields } = input;
      return saveBytes(parse(z.strictObject(fileFields).refine(versioned), fields), data, null, sync);
    }
    const { data, ...request } = parse(fileInput, input);
    const bytes = Buffer.from(data, 'base64');
    check(bytes.length && bytes.toString('base64') === data, 'Provide a nonempty file in base64.');
    return saveBytes(request, bytes, null, sync);
  }
  // A provider may change its validator without changing the file. Refresh
  // the existing binding, preserving concurrent links and revision history.
  async function refreshSource(prior, validator) {
    requireWrite(true);
    if (connection) check(await fileAccess(store, connection), 'File access is disabled.', 403);
    const previous = prior.sync.validator;
    const refresh = ['etag', 'blob', 'version'].some(k => previous?.[k] !== validator[k]);
    const usage = refresh && await state();
    const latest = await current(prior.id);
    check(latest.version === prior.version && latest.sync?.key === prior.sync.key,
      'The file changed during sync. Try again.', 409);
    if (refresh) await db.commit(usage, [['file#' + prior.id, { ...latest, sync: { ...latest.sync, validator } }]], connection);
    return { id: prior.id, version: prior.version, name: prior.name, changed: false };
  }
  async function importFile(input, marker, at) {
    const request = parse(fileInput, input);
    const entry = await db.read(marker);
    if (entry) {
      const previous = await db.read('file#' + entry.id);
      return { added: 0, file: live(previous) ? { id: entry.id, version: 1 } : null };
    }
    const { data, ...fields } = request;
    const { file } = await saveBytes(fields, Buffer.from(data, 'base64'), null, null, { marker, at });
    return { added: 1, file: { id: file.id, version: file.version } };
  }
  async function saveBytes(request, bytes, upload, sync, imported) {
    requireWrite(Boolean(request.id));
    check(bytes.length && bytes.length <= maxFileBytes, 'Files can be up to 16 MiB.', 413);
    const previous = request.id && await current(request.id);
    if (previous) checkVersion(previous, request.version);
    if (sync && connection) check(previous?.sync?.key === sync.key && previous.version === previous.sync.version,
      'The file changed during sync. Try again.', 409);
    const version = (previous?.version ?? 0) + 1;
    check(version <= 30, 'This file has 30 revisions. Save a new file.', 409);
    const memoryIds = request.memoryIds ?? previous?.memoryIds ?? [];
    if (request.memoryIds) await verifyMemories(memoryIds);
    const charge = await db.allocation({ used: bytes.length, reserved: upload ? -upload.size : 0 });
    const mime = /^[\w.+-]+\/[\w.+-]+$/u.test(request.mime) ? request.mime.toLowerCase() : 'application/octet-stream';
    const sha = digest(bytes);
    const { chunks, summary, truncated } = await indexDocument({ name: request.name, mime, bytes }, store.embed);
    // Take the generation after potentially slow extraction, then recheck
    // the expected version before allocating storage.
    const usage = await state();
    if (imported) check(!await db.read(imported.marker), 'Attachment was imported concurrently. Retry to continue.', 409);
    if (sync && !previous) check(!(await db.list('file#')).some(f => live(f) && f.sync?.key === sync.key),
      'This source is already connected. Refresh and try again.', 409);
    const latest = previous && await current(request.id);
    if (latest) {
      checkVersion(latest, request.version);
      check(previous.updatedAt === latest.updatedAt, 'File links changed. Refresh and try again.', 409);
    }
    usage.usedBytes += bytes.length;
    if (!previous) usage.fileCount++;
    check(usage.fileCount <= 100 && usage.usedBytes <= maxBytes, 'This profile can hold 100 files and 100 MiB including revisions.', 409);
    if (!upload) await uploads.checkReservations(usage.usedBytes);
    const now = Date.now();
    const id = request.id ?? randomUUID();
    const expiresAt = previous ? previous.expiresAt : usage.retentionDays ? now + usage.retentionDays * 86400000 : null;
    const file = { id, version, name: request.name, mime, size: bytes.length, summary, truncated,
      createdAt: previous?.createdAt ?? imported?.at ?? now, updatedAt: imported?.at ?? now, memoryIds, source, expiresAt };
    const text = chunks.map(c => c.text).join('\n\n');
    const bounds = revisionBounds(file, bytes);
    const object = await db.upload(bytes, sha);
    const metadata = sync || previous?.sync;
    const latestFile = metadata ? { ...file, sync: metadata } : file;
    const changes = [
      [revisionKey(id, version), { file, sha, object, text, ...bounds }, bytes],
      ['file#' + id, latestFile], ['index#' + id, { id, version, name: file.name, chunks }],
    ];
    if (imported) changes.push([imported.marker, { id }]);
    let cleanup;
    try {
      if (upload) cleanup = await releaseUpload(upload.id, changes);
      await db.commit(usage, changes, connection, charge);
    } catch (error) {
      // Never erase the winner on an ambiguous network error or a competing write.
      if (object && (error instanceof FileError || (await db.read(revisionKey(id, version)))?.object?.Key !== object.Key)) {
        await db.purge([object]);
      }
      throw error;
    }
    // A failed temporary-object cleanup retries on list. Publication has
    // committed, so do not report a failure that could create a duplicate.
    await cleanup?.();
    return { file: latestFile };
  }
  async function revisionInfo(fileId, requested) {
    const latest = await current(parse(id, fileId));
    const number = requested === undefined ? latest.version : parse(version, requested);
    const key = revisionKey(fileId, number);
    const row = await db.read(key);
    check(row, 'File revision not found.', 404);
    return { key, row, file: number === latest.version ? latest : row.file };
  }
  async function download(fileId, requested) {
    const { key, row, file } = await revisionInfo(fileId, requested);
    const bytes = await db.download(key, row);
    const text = plainTextDocument({ name: file.name, mime: file.mime, bytes }) ?? row.text;
    return { file, data: bytes.toString('base64'), text };
  }
  async function downloadPart(fileId, requested, index = 0) {
    return pages.downloadPart(db, await revisionInfo(fileId, requested), index);
  }
  async function filePage(input) {
    return pages.filePage(db, await revisionInfo(input.id, input.version), input);
  }
  async function reindex(fileId, input) {
    requireWrite(true);
    const { version, ocrPages, ocrTruncated } = parse(reindexInput, input);
    const { key, row, file } = await revisionInfo(fileId);
    checkVersion(file, version);
    if (ocrPages) check(/^image\/(?:png|jpeg|webp|gif)$/u.test(file.mime) ||
      file.mime === 'application/pdf' || /\.(?:pdf|png|jpe?g|webp|gif)$/iu.test(file.name),
      'OCR is available for images and PDFs.');
    const bytes = await db.download(key, row);
    const { chunks, summary, truncated } = await indexDocument({ ...file, bytes, ocrPages, ocrTruncated }, store.embed);
    check(chunks.length, 'No text was found. The existing file and search index are unchanged.', 422);
    const usage = await state();
    const latest = await current(fileId);
    checkVersion(latest, version);
    check(file.updatedAt === latest.updatedAt, 'File changed. Refresh and try again.', 409);
    const changes = { summary, truncated, ocr: Boolean(ocrPages), updatedAt: Date.now() };
    const next = { ...latest, ...changes };
    // Keep blank pages so an exported scan retains its page numbers.
    const text = ocrPages ? ocrPages.map(page => page.trim().replace(/\n{2,}/gu, '\n')).join('\n\n') :
      chunks.map(c => c.text).join('\n\n');
    await db.commit(usage, [
      [key, { ...row, file: { ...row.file, ...changes }, text, ...revisionBounds(file, bytes) }, bytes],
      ['file#' + fileId, next],
      ['index#' + fileId, { id: fileId, version, name: file.name, chunks }],
    ], connection);
    return { file: next };
  }
  async function history(fileId) {
    const file = await current(parse(id, fileId));
    const [rows, threads] = await Promise.all([db.list('revision#' + fileId + '#'), db.list('links#')]);
    const versions = rows.map(r => r.file.version === file.version ? file : r.file).sort((a, b) => b.version - a.version);
    const conversations = threads.filter(t => t.messages.some(m => m.files.some(f => f.id === fileId)))
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt })).sort(newest);
    return { file, versions, conversations };
  }
  async function link(fileId, input) {
    requireWrite(true);
    const update = parse(z.strictObject({ version, memoryIds }), input);
    const usage = await state();
    const file = await current(parse(id, fileId));
    checkVersion(file, update.version);
    await verifyMemories(update.memoryIds);
    file.memoryIds = update.memoryIds;
    file.updatedAt = Date.now();
    await db.commit(usage, [['file#' + fileId, file]], connection);
    return { file };
  }

  // The durable purge receipt survives a failed S3 call. Replaying deletes
  // exact version IDs only, never an unrelated object or a replacement.
  async function purge(receipt) {
    await db.purge(receipt.objects);
    const usage = await state();
    await db.commit(usage, [['purge#' + receipt.id]]);
  }
  async function removeFile(fileId, expired = false) {
    const usage = await state();
    const file = await db.read('file#' + parse(id, fileId));
    check(file && (!expired || !live(file)), 'File not found.', 404);
    const revisions = await db.list('revision#' + fileId + '#');
    const charge = await db.allocation({ used: -revisions.reduce((sum, { file }) => sum + file.size, 0) });
    const changes = [['file#' + fileId], ['index#' + fileId]];
    for (const { file: rev } of revisions) {
      changes.push([revisionKey(fileId, rev.version)]);
      usage.usedBytes -= rev.size;
    }
    usage.fileCount--;
    const receipt = { id: fileId, objects: revisions.map(r => r.object).filter(Boolean) };
    if (receipt.objects.length) changes.push(['purge#' + fileId, receipt]);
    await db.commit(usage, changes, undefined, charge);
    if (receipt.objects.length) await purge(receipt);
    return { deleted: true };
  }
  async function files(query = '', embedQuery = store.embed) {
    const term = keyword(query);
    await uploads.cleanupUploads();
    const all = await db.list('file#');
    const expired = all.filter(file => !live(file));
    // Enforce expiry on every read. Reclaim storage in bounded batches.
    if (store.fileStorage) {
      for (const pending of (await db.list('purge#')).slice(0, 2)) await purge(pending);
    }
    for (const file of expired.slice(0, 2)) await removeFile(file.id, true);
    let files = all.filter(live).sort(newest);
    if (term && files.length) {
      const docs = await db.list('index#');
      const latest = new Map(files.map(file => [file.id, file]));
      const hits = await searchDocuments(docs.filter(d => latest.get(d.id)?.version === d.version), term, embedQuery);
      files = hits.map(hit => ({ ...latest.get(hit.id), ...hit }));
    }
    const { usedBytes, retentionDays } = await state();
    return { files, usedBytes, maxBytes, maxFileBytes, retentionDays };
  }

  async function saveConversation(input) {
    const request = parse(threadInput, input);
    requireWrite();
    const usage = await state();
    const prior = request.id && await thread(request.id);
    if (prior) checkVersion(prior, request.version);
    const now = Date.now();
    const messages = request.messages.map(m => ({ ...m, id: randomUUID(), createdAt: now, source }));
    const conversation = {
      id: request.id ?? randomUUID(), title: prior?.title ?? request.title, source: prior?.source ?? source,
      createdAt: prior?.createdAt ?? now, updatedAt: now, version: (prior?.version ?? 0) + 1,
      messages: [...(prior?.messages ?? []), ...messages],
    };
    await commitConversation(usage, conversation, prior, messages);
    return { conversation };
  }
  async function commitConversation(usage, conversation, prior, messages, extra = []) {
    const size = measure(conversation);
    check(conversation.messages.length <= 100 && size <= 180 * 1024, 'Start a new conversation after 100 messages or 180 KiB.', 413);
    usage.threadBytes += size - (prior ? measure(prior) : 0);
    if (!prior) usage.threadCount++;
    check(usage.threadCount <= 100 && usage.threadBytes <= 2 * 1024 * 1024,
      'This profile can hold 100 conversations and 2 MiB of messages.', 409);
    await verifyMemories(messages.flatMap(m => m.memoryIds));
    const refs = messages.flatMap(m => m.files);
    const fileIds = [...new Set(refs.map(r => r.id))];
    check(fileIds.length <= 48, 'Link at most 48 distinct files in one request.');
    for (let i = 0; i < fileIds.length; i += 6) {
      const batch = await Promise.all(fileIds.slice(i, i + 6).map(current));
      for (const file of batch) check(!refs.some(r => r.id === file.id && r.version > file.version), 'Unknown file revision.', 404);
    }
    const { id, title, updatedAt } = conversation;
    const links = { id, title, updatedAt, messages: conversation.messages.map(({ id, files, memoryIds }) => ({ id, files, memoryIds })) };
    if (connection) extra.push(...await stageConversation(db, id, messages));
    await db.commit(usage, [['thread#' + id, conversation], ['links#' + id, links], ...extra], connection);
  }

  // Each receipt holds at most one page of opaque message IDs. Keep receipts
  // after deletion so a retry or a watcher cannot restore discarded content.
  async function importMessages(title, prefix, incoming) {
    requireWrite();
    const usage = await state();
    const parts = await db.list(prefix);
    const known = new Map(parts.flatMap(p => p.ids.map(id => [id, p.id])));
    const fresh = [], upgrades = new Map();
    for (const item of new Map(incoming.map(m => [m.id, m])).values()) {
      if (!known.has(item.id)) fresh.push({ ...item, source });
      else if (!connection && (item.files.length || item.memoryIds.length)) {
        const id = known.get(item.id);
        if (!upgrades.has(id)) upgrades.set(id, []);
        upgrades.get(id).push(item);
      }
    }
    // A dashboard owner can repeat an import with attachments enabled.
    // Only merge new references, never replace a saved message or its text.
    for (const [id, items] of upgrades) {
      const prior = await db.read('thread#' + id);
      if (!prior) continue;
      const data = structuredClone(prior);
      for (const m of items) {
        const target = data.messages.find(old => old.id === m.id);
        if (!target || target.text !== m.text || target.role !== m.role) continue;
        target.memoryIds = [...new Set([...target.memoryIds, ...m.memoryIds])];
        for (const f of m.files) {
          if (!target.files.some(old => old.id === f.id && old.version === f.version && old.role === f.role)) target.files.push(f);
        }
        check(target.memoryIds.length <= 12 && target.files.length <= 12, 'Too many references on this message.', 409);
      }
      if (measure(data) === measure(prior)) continue;
      data.version++;
      await commitConversation(usage, data, prior, items);
      return importMessages(title, prefix, incoming);
    }
    if (!fresh.length) return { added: 0 };
    const last = parts.at(-1);
    let prior = last && await db.read('thread#' + last.id);
    const make = base => ({
      id: base?.id ?? randomUUID(), title: base?.title ?? title, source: base?.source ?? source,
      createdAt: Math.min(base?.createdAt ?? Infinity, ...fresh.map(m => m.createdAt)),
      updatedAt: Math.max(base?.updatedAt ?? 0, ...fresh.map(m => m.createdAt)),
      version: (base?.version ?? 0) + 1, messages: [...(base?.messages ?? []), ...fresh],
    });
    let data = make(prior);
    if (prior && (data.messages.length > 100 || measure(data) > 180 * 1024)) {
      prior = null;
      data = make(null);
    }
    const part = prior ? last.part : (last?.part ?? 0) + 1;
    const receipt = { id: data.id, part, ids: [...(prior ? last.ids : []), ...fresh.map(m => m.id)] };
    await commitConversation(usage, data, prior, fresh, [[prefix + String(part).padStart(8, '0'), receipt]]);
    return { added: fresh.length };
  }
  async function conversations(query = '') {
    const q = keyword(query);
    const conversations = (await db.list('thread#')).filter(t => !q || [t.title, t.source, ...t.messages.map(m => m.text)]
      .some(text => text.toLowerCase().includes(q))).sort(newest)
      .map(t => ({ ...t, messages: t.messages.map(m => {
        const match = q ? m.text.toLowerCase().indexOf(q) : -1;
        if (match < 0) return { ...m, text: m.text.slice(0, 160) };
        const start = Math.max(0, match - 64);
        const end = match + q.length + 96;
        return { ...m, match: true, text: (start ? '…' : '') + m.text.slice(start, end) + (end < m.text.length ? '…' : '') };
      }) }));
    return { conversations };
  }
  async function removeConversation(threadId) {
    const usage = await state();
    const row = await thread(parse(id, threadId));
    usage.threadBytes -= measure(row);
    usage.threadCount--;
    const changes = [['thread#' + threadId], ['links#' + threadId]];
    const organizer = await db.read('organizer');
    if (organizer?.suggestions.some(s => s.note?.thread === threadId)) {
      organizer.suggestions = organizer.suggestions.filter(s => s.note?.thread !== threadId);
      changes.push(['organizer', organizer]);
    }
    await db.commit(usage, changes);
    return { deleted: true };
  }
  async function graph() {
    const [files, conversations] = await Promise.all([db.list('file#'), db.list('links#')]);
    return { files: files.filter(live).map(({ id, name, updatedAt, memoryIds }) => ({ id, name, updatedAt, memoryIds })), conversations };
  }
  async function settings(userId, update) {
    check(!connection && (store.db ? store.profile(userId, profileId) : store.userId === userId),
      'Only the owner can manage these settings.', 403);
    const grants = store.remoteConnections ? await store.remoteConnections() : store.grants(userId);
    const active = grants.filter(g => g.profileId === profileId && g.client !== 'kiro' && !g.revokedAt && g.expiresAt > Date.now());
    const usage = await state();
    if (update !== undefined) {
      const item = parse(settingsInput, update);
      const changes = [];
      if ('enabled' in item) {
        const grant = active.find(g => g.id === item.id);
        check(grant, 'Choose an active connection in this profile.', 404);
        changes.push(['access#' + item.id, item.enabled
          ? { id: item.id, permission: grant.permission, createdAt: grant.createdAt, enabledAt: Date.now() } : null]);
      } else usage.retentionDays = item.retentionDays;
      await db.commit(usage, changes);
    }
    const access = await db.list('access#');
    return { retentionDays: usage.retentionDays, ...(update === undefined && { accountStorage: await accountStorage(store, userId) }),
      connections: active.map(({ id, label, permission, createdAt }) =>
      ({ id, label, permission, enabled: access.some(a => a.id === id && a.createdAt === createdAt && a.permission === permission) })) };
  }
  const { uploadChunk, assembleUpload, finishUpload, cancelUpload } = uploads;
  return { files, saveFile, importFile, importMessages, refreshSource, current, beginUpload, uploadChunk, assembleUpload, releaseUpload, finishUpload, cancelUpload,
    history, download, downloadPart, filePage, reindex, link, removeFile, conversations, saveConversation,
    conversation: async threadId => ({ conversation: await thread(parse(id, threadId)) }), removeConversation, settings, graph };
}
