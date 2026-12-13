import { FileError } from './file-storage.js';
import { plainTextDocument } from './document-index.js';
import { chunkBytes } from './file-uploads.js';

const directLimit = 3 * 1024 * 1024;
const previewLimit = 80000;
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export async function downloadPart(db, { key, row, file }, index) {
  const parts = file.size <= directLimit ? 1 : Math.ceil(file.size / chunkBytes);
  if (!Number.isInteger(index) || index < 0 || index >= parts) throw new FileError('Invalid part number.');
  const bytes = parts === 1 ? await db.download(key, row) :
    await db.download(key, row, index * chunkBytes, Math.min(file.size, (index + 1) * chunkBytes));
  let text = '', partial = false;
  if (!index) {
    const original = parts === 1 ? plainTextDocument({ ...file, bytes }) :
      row.offsets && decode(bytes.subarray(0, row.offsets.find(([n]) => n >= previewLimit)?.[1] ?? row.offsets.at(-1)[1]));
    const value = original ?? row.text;
    text = value.slice(0, previewLimit).replace(/[\uD800-\uDBFF]$/u, '');
    partial = value.length > text.length || (original == null && file.truncated);
  }
  return { file, data: bytes.toString('base64'), text, partial, sha256: row.sha, part: index, parts };
}

// Offsets in the tool protocol are characters in the chosen representation.
// Base64 reads start at a quartet boundary, raw UTF-8 at a known code point.
export async function filePage(db, { key, row, file }, { format, offset, limit }) {
  let text = row.text, start = 0, total = text.length;
  if (format !== 'base64') {
    if (row.offsets) {
      total = row.offsets.at(-1)[0];
      if (offset < total) {
        const [first, from] = row.offsets.findLast(([n]) => n <= offset);
        const [, to] = row.offsets.find(([n]) => n >= Math.min(offset + limit, total));
        text = decode(await db.download(key, row, from, to));
        start = first;
      }
    } else if (!row.checksums) {
      // Revisions created before range support have no sparse index.
      text = plainTextDocument({ ...file, bytes: await db.download(key, row) }) ?? row.text;
      total = text.length;
    }
    if (format === 'text' || total) {
      let end = Math.min(total, offset + limit);
      if (end < total && /[\uD800-\uDBFF]/u.test(text[end - start - 1])) end--;
      return { file, format: 'text', text: text.slice(offset - start, end - start), total,
        nextOffset: end < total ? end : null };
    }
  }
  total = Math.ceil(file.size / 3) * 4;
  const end = Math.min(total, offset + limit);
  let data = '';
  if (offset < end) {
    const from = Math.floor(offset / 4) * 3;
    const to = Math.min(file.size, Math.ceil(end / 4) * 3);
    const bytes = await db.download(key, row, from, to);
    data = bytes.toString('base64').slice(offset % 4, offset % 4 + end - offset);
  }
  return { file, format: 'base64', data, total, sha256: row.sha, nextOffset: end < total ? end : null };
}
