import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { id, memoryInput, memoryStatus, profileInput, relationship, secret } from './contracts.js';
import { hostedMembership, localMembership, membership, projectPage, currentMembership } from './project-membership.js';
import { validGraphChanges } from './graph-storage.js';
import { digest, token } from './security.js';
import { stableId } from './workspace-records.js';
import { canonical, publishableSkill, skillName, skillVersion } from './skills.js';
import { FileError, records } from './file-storage.js';
import { chunkBytes, library, maxFileBytes, name as fileName } from './files.js';
import { indexDocument, revisionBounds } from './document-index.js';

// Only these portable fields can cross the boundary. Access records, receipts,
// storage paths, object version IDs and search indexes have no archive format.
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const version = z.int().positive();
const clock = z.int().nonnegative().max(8640000000000000);
const label = z.string().max(254);
const retention = z.union([z.literal(0), z.literal(30), z.literal(90), z.literal(365)]);
const ids = z.array(id).max(12);
const snapshot = memoryInput.extend({ version, updatedAt: clock, editor: label.nullable() });
const memory = z.strictObject({
  id, source: z.enum(['user', 'agent']), sourceLabel: label, createdAt: clock, status: memoryStatus,
  versions: z.array(snapshot).min(1).max(11),
}).refine(m => m.versions.every((v, i) => v.version === m.versions[0].version - i));
const thread = z.strictObject({
  id, version, createdAt: clock, updatedAt: clock, source: label, title: z.string().min(1).max(120),
  messages: z.array(z.strictObject({
    id, createdAt: clock, source: label, role: z.enum(['user', 'assistant', 'system', 'tool']),
    text: z.string().min(1).max(8000), memoryIds: ids,
    files: z.array(z.strictObject({ id, version, role: z.enum(['generated', 'referenced']) })).max(12),
  })).min(1).max(100),
}).refine(t => measure(t) <= 180 * 1024 && new Set(t.messages.map(m => m.id)).size === t.messages.length);
const file = z.strictObject({
  id, version: version.max(30), name: fileName, mime: z.string().max(128).regex(/^[\w.+-]+\/[\w.+-]+$/u),
  size: z.int().positive().max(maxFileBytes), createdAt: clock, updatedAt: clock, source: label,
  memoryIds: ids, expiresAt: clock.nullable(),
});
const pin = { name: skillName, version: skillVersion };
const page = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('memories'), items: z.array(memory).min(1).max(10) }),
  z.strictObject({ type: z.literal('links'), items: z.array(relationship).min(1).max(12) }),
  z.strictObject({ type: z.literal('conversation'), conversation: thread }),
  z.strictObject({ type: z.literal('file'), file, sha256: hash,
    ocr: z.strictObject({ text: z.string().min(1).max(76800), truncated: z.boolean() }).optional() }),
  z.strictObject({ type: z.literal('skill'), version: skillVersion, bundle: publishableSkill }),
]);
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inventory') }),
  z.strictObject({ action: z.literal('memories'), after: id.nullish() }),
  z.strictObject({ action: z.literal('file'), id, version: version.max(30), part: z.int().min(0).max(15) }),
  z.strictObject({ action: z.literal('conversation'), id }),
  z.strictObject({ action: z.literal('skill'), ...pin }),
  z.strictObject({ action: z.literal('validate'), page }),
  profileInput.extend({ action: z.literal('begin'), retentionDays: retention, root: hash, archive: hash.optional() }),
  z.strictObject({ action: z.literal('resume'), root: hash, archive: hash }),
  z.strictObject({ action: z.literal('stage'), token: secret, page, next: hash }),
  z.strictObject({ action: z.literal('restore'), token: secret, page, next: hash, uploadId: id.optional() }),
  z.strictObject({ action: z.literal('finish'), token: secret }),
]);

function check(ok, message = 'Invalid backup record.', status = 400) {
  if (!ok) throw new FileError(message, status);
}
const measure = value => Buffer.byteLength(JSON.stringify(value));
const changed = 'The profile changed. Start a fresh backup.';
const conflict = 'The new profile changed during restore.';
const remap = (profile, kind, original) => stableId([profile, kind, original]);

async function inventory(store, owner, profile, db) {
  const [state, current, conversations, skills] = await Promise.all([
    db.read('state'), db.list('file#'), db.list('links#'), store.skills?.list(owner, profile.id),
  ]);
  return {
    name: profile.name, generation: state?.generation ?? null, retentionDays: state?.retentionDays ?? 0,
    files: current.filter(f => !f.expiresAt || f.expiresAt > Date.now()).map(({ id, version }) => ({ id, version })),
    conversations: conversations.map(c => c.id), skills: skills ?? [],
  };
}

async function exportMemories(store, profile, after) {
  const { items, next } = await store.exportPage(profile, after);
  const rows = items.slice(0, 10);
  await projectPage(store, profile, { items: rows });
  const memories = await Promise.all(rows.map(async row => {
    const versions = await store.history(profile, row.id);
    check(versions?.[0]?.version === row.version, changed, 409);
    const { id, createdAt, source, sourceLabel, status = 'active' } = row;
    return { id, createdAt, source, sourceLabel, status, versions };
  }));
  return { items: memories, links: rows.flatMap(row => row.links ?? []), next: items.length > 10 ? rows.at(-1).id : next };
}

async function exportFile(db, { id, version, part }) {
  const latest = await db.read('file#' + id);
  check(latest && (!latest.expiresAt || latest.expiresAt > Date.now()), changed, 409);
  const key = 'revision#' + id + '#' + version;
  const row = await db.read(key);
  check(row && version <= latest.version, changed, 409);
  const original = version === latest.version ? latest : row.file;
  const { name, mime, size, memoryIds, source, createdAt, updatedAt, expiresAt, truncated, ocr } = original;
  const metadata = { id, version, name, mime, size, memoryIds, source, createdAt, updatedAt, expiresAt };
  const parts = Math.ceil(size / chunkBytes);
  check(part < parts);
  const start = part * chunkBytes;
  return {
    parts, data: (await db.download(key, row, start, Math.min(size, start + chunkBytes))).toString('base64'),
    ...(part === 0 && { page: { type: 'file', file: metadata, sha256: row.sha, ...(ocr && { ocr: { text: row.text, truncated } }) } }),
  };
}

function restoreMemories(store, profile, items) {
  const rows = items.map(({ versions: [current, ...history], id, ...fields }) => {
    const { editor, ...record } = current;
    return { ...fields, ...record, id: remap(profile, 'memory', id), editor, history };
  });
  if (!store.db) {
    // The same transaction path rebuilds the timeline, capture index and vectors.
    return { hosted: rows.map(row => store.put('MEMORY#' + profile + '#' + row.id, row)) };
  }
  return { local() {
    const update = store.db.prepare(`UPDATE memories SET version = ?, history = ?, edited_by = ?, updated_at = ?, graph = ?
      WHERE profile_id = ? AND id = ?`);
    for (const row of rows) {
      check(!store.memory(profile, row.id), conflict, 409);
      store.createMemory(profile, row, row.source, row.sourceLabel, row.createdAt, row.id);
      update.run(row.version, JSON.stringify(row.history), row.editor, row.updatedAt, JSON.stringify({ status: row.status }), profile, row.id);
    }
  } };
}

// Both sides of each edge travel in one transaction. Restore saved statuses as
// recorded, including superseded chains which cannot be replayed in any order.
async function restoreLinks(store, profile, items) {
  const memoryId = value => remap(profile, 'memory', value);
  const edges = items.map(({ from, to, type }) => ({ from: memoryId(from), to: memoryId(to), type }));
  const ids = [...new Set(edges.flatMap(e => [e.from, e.to]))];
  const snapshots = store.db ? store.metadataRows(profile, ids) : new Map((await store.graphRows(profile, ids)).map(m => [m.id, m]));
  check(snapshots.size === ids.length, 'A relationship refers to a missing memory.');
  const rows = new Map([...snapshots].map(([id, row]) => [id, { ...row, links: [...(row.links ?? [])] }]));
  const assignments = new Map();
  for (const edge of edges) {
    check(edge.from !== edge.to);
    if (edge.type === 'part_of') {
      const member = rows.get(edge.from), project = rows.get(edge.to);
      const key = edge.from + '#' + edge.to;
      check(!assignments.has(key) && !await currentMembership(store, profile, member, project));
      assignments.set(key, membership(member, project));
      member.status ??= 'active';
      project.status ??= 'active';
      continue;
    }
    for (const endpoint of [edge.from, edge.to]) {
      const row = rows.get(endpoint);
      row.status ??= 'active';
      check(row.links.length < 24 && !row.links.some(e => e.from === edge.from && e.to === edge.to && e.type === edge.type));
      row.links.push(edge);
    }
  }
  const changes = [...rows.values()];
  if (!store.db) {
    check(validGraphChanges(changes, snapshots), conflict, 409);
    return { hosted: [...changes.map(row => store.graphWrite(profile, row)),
      ...[...assignments.values()].flatMap(ref => hostedMembership(store, profile, ref))] };
  }
  return { local() {
    check(validGraphChanges(changes, store.metadataRows(profile, ids)), conflict, 409);
    for (const ref of assignments.values()) localMembership(store, profile, ref);
    store.writeGraph(profile, changes);
  } };
}

async function restoreConversation(db, profile, input, state, advance) {
  const memoryId = value => remap(profile, 'memory', value);
  const id = remap(profile, 'thread', input.id);
  const messages = input.messages.map(m => ({ ...m, id: remap(profile, 'message', m.id), memoryIds: m.memoryIds.map(memoryId),
    files: m.files.map(f => ({ ...f, id: remap(profile, 'file', f.id) })) }));
  const conversation = { ...input, id, messages };
  const { title, updatedAt } = conversation;
  const links = { id, title, updatedAt, messages: messages.map(({ id, files, memoryIds }) => ({ id, files, memoryIds })) };
  state.threadBytes += measure(conversation);
  check(++state.threadCount <= 100 && state.threadBytes <= 2 * 1024 * 1024, 'Conversation quota exceeded.');
  check(!await db.read('thread#' + id), conflict, 409);
  await db.commit(state, [['thread#' + id, conversation], ['links#' + id, links], advance]);
}

async function restoreFile(store, db, profile, { file, sha256, ocr }, uploadId, state, advance) {
  const api = library(store, profile);
  const bytes = await api.assembleUpload(uploadId);
  check(bytes.length === file.size && digest(bytes) === sha256, 'The file checksum did not match.');
  const id = remap(profile, 'file', file.id);
  const current = await db.read('file#' + id);
  check((current?.version ?? 0) + 1 === file.version && (!current || current.expiresAt === file.expiresAt), conflict, 409);
  state.usedBytes += bytes.length;
  if (!current) state.fileCount++;
  check(state.fileCount <= 100 && state.usedBytes <= 100 * 1024 * 1024, 'File quota exceeded.');
  const charge = await db.allocation({ used: bytes.length, reserved: -bytes.length });
  const ocrPages = ocr?.text.split('\n\n');
  if (ocrPages?.length > 12) ocrPages.push(ocrPages.splice(11).join('\n\n'));
  const { chunks, summary, truncated } = await indexDocument({ name: file.name, mime: file.mime, bytes,
    ...(ocr && { ocrPages, ocrTruncated: ocr.truncated }) }, store.embed);
  const metadata = { ...file, id, summary, truncated, ...(ocr && { ocr: true }),
    memoryIds: file.memoryIds.map(value => remap(profile, 'memory', value)) };
  const key = 'revision#' + id + '#' + file.version;
  const bounds = revisionBounds(metadata, bytes);
  const changes = [['file#' + id, metadata], ['index#' + id, { id, version: file.version, name: file.name, chunks }], advance];
  const cleanup = await api.releaseUpload(uploadId, changes);
  const object = await db.upload(bytes, sha256);
  try {
    changes.push([key, { file: metadata, sha: sha256, object, text: ocr?.text ?? chunks.map(c => c.text).join('\n\n'), ...bounds }, bytes]);
    await db.commit(state, changes, undefined, charge);
  } catch (error) {
    if (object && (await db.read(key))?.object?.Key !== object.Key) await db.purge([object]);
    throw error;
  }
  await cleanup();
}

export async function backupRoute(store, user, profile, input) {
  const parsed = request.safeParse(input);
  check(parsed.success, 'Invalid backup request or record. Check the archive format and limits.');
  const op = parsed.data;
  const db = records(store, profile.id);
  switch (op.action) {
    case 'inventory': return inventory(store, user.id, profile, db);
    case 'memories': return exportMemories(store, profile.id, op.after);
    case 'file': return exportFile(db, op);
    case 'conversation': {
      const conversation = await db.read('thread#' + op.id);
      check(conversation, changed, 409);
      return { type: 'conversation', conversation };
    }
    case 'skill': {
      const bundle = await store.skills?.get(user.id, profile.id, op.name, op.version);
      check(bundle, changed, 409);
      return { type: 'skill', version: op.version, bundle };
    }
    case 'begin': {
      const key = token();
      const now = Date.now();
      const marker = { key: digest(key), expected: op.root, root: op.root, archive: op.archive ?? null, expires: now + 86400000 };
      const state = { generation: randomUUID(), usedBytes: 0, fileCount: 0, threadBytes: 0, threadCount: 0,
        retentionDays: op.retentionDays };
      const target = await store.createProfile(user.id, op.name, now, [['state', state], ['restore', marker]]);
      check(target, 'A profile with that name already exists.', 409);
      return { profile: target, token: key };
    }
  }
  if (op.page?.type === 'file') {
    check(store.db || store.fileStorage, 'File storage is not configured.', 503);
    check(!op.page.file.expiresAt || op.page.file.expiresAt > Date.now(), 'A file in this archive has expired.');
  }
  if (op.page?.type === 'skill') {
    check(store.skills, 'Skill storage is not configured.', 503);
    check(canonical(op.page.bundle).version === op.page.version, 'Skill checksum mismatch.');
  }
  if (op.action === 'validate') return { valid: true };

  // Only begin() can mint a restore marker. Bind it to the fresh profile and
  // to this exact sequence of pages, across independent Lambda invocations.
  const state = await db.read('state');
  const marker = await db.read('restore');
  // The authenticated owner must select the same destination and present
  // the original manifest and page chain. Rotate the secret on every resume.
  if (op.action === 'resume') {
    const matches = row => row?.archive === op.archive && row.root === op.root && row.expires > Date.now();
    if (matches(state?.completedRestore)) return { profile, complete: true };
    check(matches(marker), 'No matching restore in this profile. Check the backup and destination or start a new restore.', 409);
    const key = token();
    await db.commit(state, [['restore', { ...marker, key: digest(key) }]]);
    return { profile, token: key, expected: marker.expected };
  }
  check(marker && marker.key === digest(op.token) && marker.expires > Date.now(), 'Invalid or expired restore session.', 403);
  if (op.action === 'finish') {
    check(marker.expected === digest('end'), 'Restore is incomplete.', 409);
    if (marker.archive) state.completedRestore = { archive: marker.archive, root: marker.root, expires: marker.expires };
    await db.commit(state, [['restore']]);
    return { profile };
  }
  check(marker.expected === digest(digest(JSON.stringify(input.page)) + op.next), 'Unexpected backup page.', 409);
  const advance = ['restore', { ...marker, expected: op.next }];
  const part = op.page;
  if (op.action === 'stage') {
    check(part.type === 'file');
    const { name, size, mime } = part.file;
    const pending = (await db.list('upload#')).find(item => item.owner === 'workspace' && item.expiresAt > Date.now() &&
      item.sha256 === part.sha256 && item.size === size && !item.request.id && item.request.name === name && item.request.mime === mime);
    if (pending) return { uploadId: pending.id, parts: pending.parts.length, chunkBytes, received: pending.parts.map(Boolean) };
    return library(store, profile.id).beginUpload({ name, size, mime, sha256: part.sha256 });
  }
  if (part.type === 'conversation') await restoreConversation(db, profile.id, part.conversation, state, advance);
  else if (part.type === 'file') {
    check(op.uploadId, 'A file upload is required.');
    await restoreFile(store, db, profile.id, part, op.uploadId, state, advance);
  } else {
    let extra;
    if (part.type === 'memories') extra = restoreMemories(store, profile.id, part.items);
    if (part.type === 'links') extra = await restoreLinks(store, profile.id, part.items);
    if (part.type === 'skill' && !await store.skills.get(user.id, profile.id, part.bundle.name, part.version)) {
      await store.skills.publish(user.id, profile.id, part.bundle);
    }
    await db.commit(state, [advance], undefined, undefined, extra);
  }
  return { restored: true };
}
