import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id } from './contracts.js';
import { digest, FileError } from './file-storage.js';

// Divisible by three so original data can be reconstructed by concatenating
// the base64 parts, with padding confined to the last part.
export const chunkBytes = 2097150;
const maxStagedBytes = 32 * 1024 * 1024;
const partKey = (upload, index) => 'part#' + upload.id + '#' + index;
const chunkInput = z.strictObject({
  index: z.number().int().nonnegative(),
  data: z.string().min(1).max(chunkBytes / 3 * 4),
});

export function uploadSessions({ db, state, connection, requireWrite, purge, check, parse, maxBytes, saveBytes }) {
  const owner = connection?.id ?? 'workspace';
  async function session(uploadId) {
    const record = await db.read('upload#' + parse(id, uploadId));
    check(record?.owner === owner && record.expiresAt > Date.now(), 'Upload not found or expired.', 404);
    requireWrite(Boolean(record.request.id));
    return record;
  }

  // Remove all partial bytes in the same transaction as file publication.
  // As for revisions, the S3 receipt remains durable until purge succeeds.
  function release(upload, changes) {
    changes.push(['upload#' + upload.id]);
    const receipt = { id: 'upload-' + upload.id, objects: [] };
    upload.parts.forEach((part, index) => {
      if (part?.object) receipt.objects.push(part.object);
      else if (part) changes.push([partKey(upload, index)]);
    });
    if (receipt.objects.length) changes.push(['purge#' + receipt.id, receipt]);
    return receipt;
  }
  async function cancelUpload(uploadId, expired = false) {
    const usage = await state();
    const upload = expired ? await db.read('upload#' + uploadId) : await session(uploadId);
    if (expired && (!upload || upload.expiresAt > Date.now())) return;
    const changes = [];
    const receipt = release(upload, changes);
    const charge = await db.allocation({ reserved: -upload.size });
    await db.commit(usage, changes, expired ? undefined : connection, charge);
    if (receipt.objects.length) await purge(receipt);
    return { deleted: true };
  }
  async function cleanupUploads() {
    for (const upload of await db.list('upload#')) {
      if (upload.expiresAt <= Date.now()) await cancelUpload(upload.id, true);
    }
  }

  async function checkReservations(committed, additional = 0) {
    // A direct write can only crowd out existing reservations in the last
    // 32 MiB of a profile. Avoid another query for smaller libraries.
    if (!additional && committed + maxStagedBytes <= maxBytes) return;
    const active = await db.list('upload#');
    const reserved = active.reduce((sum, item) => sum + item.size, 0);
    if (additional) check(active.length < 4 && reserved + additional <= maxStagedBytes, 'Finish or cancel another upload first.', 409);
    check(committed + reserved + additional <= maxBytes, 'This upload would exceed the 100 MiB profile quota.', 409);
  }

  async function begin({ size, sha256, ...request }) {
    await cleanupUploads();
    const usage = await state();
    await checkReservations(usage.usedBytes, size);
    const id = randomUUID(), parts = Math.ceil(size / chunkBytes);
    const expiresAt = Date.now() + 3600000;
    const record = { id, owner, request, size, sha256: sha256 ?? null, expiresAt, parts: Array(parts).fill(null) };
    const charge = await db.allocation({ reserved: size });
    await db.commit(usage, [['upload#' + id, record]], connection, charge);
    return { uploadId: id, chunkBytes, parts, expiresAt };
  }

  async function uploadChunk(uploadId, input) {
    const { index, data } = parse(chunkInput, input);
    const usage = await state();
    const upload = await session(uploadId);
    const bytes = Buffer.from(data, 'base64');
    check(index < upload.parts.length && bytes.length === Math.min(chunkBytes, upload.size - index * chunkBytes) &&
      bytes.toString('base64') === data, 'Check the part number, size and base64 data.');
    const sha = digest(bytes);
    if (upload.parts[index]) {
      check(upload.parts[index].sha === sha, 'A different part is already stored at this index.', 409);
      return { index, sha256: sha };
    }
    const object = await db.upload(bytes, sha);
    upload.parts[index] = { sha, object };
    const changes = [['upload#' + upload.id, upload]];
    if (!object) changes.push([partKey(upload, index), { sha }, bytes]);
    try {
      await db.commit(usage, changes, connection);
    } catch (error) {
      if (object && (error instanceof FileError ||
          (await db.read('upload#' + upload.id))?.parts[index]?.object?.Key !== object.Key)) await db.purge([object]);
      throw error;
    }
    return { index, sha256: sha };
  }

  async function assemble(upload) {
    check(upload.parts.every(Boolean), 'Upload every part before completing the file.', 409);
    const chunks = await Promise.all(upload.parts.map((part, i) => db.download(partKey(upload, i), part)));
    const bytes = Buffer.concat(chunks);
    check(bytes.length === upload.size && (!upload.sha256 || upload.sha256 === digest(bytes)), 'File checksum mismatch.', 422);
    return bytes;
  }
  const assembleUpload = async uploadId => assemble(await session(uploadId));
  async function finishUpload(uploadId) {
    const upload = await session(uploadId);
    return saveBytes(upload.request, await assemble(upload), upload);
  }

  return { session, release, cleanupUploads, checkReservations, begin, uploadChunk, assembleUpload, finishUpload,
    cancelUpload: uploadId => cancelUpload(uploadId) };
}
