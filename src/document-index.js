import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { blockBytes, digest } from './file-storage.js';
import { documentTerms } from './workspace-records.js';

export const maxFileBytes = 16 * 1024 * 1024;
const textTypes = new Set(('txt md markdown mdx rst csv tsv log json jsonl ndjson yaml yml toml ini xml html htm css scss ' +
  'js jsx ts tsx cjs mjs py rb php go rs swift java kt c cc cpp h hpp cs sql sh bash zsh ps1 lua r scala diff patch').split(' '));
const types = new Map([
  ['application/pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/json', 'json'], ['application/xml', 'xml'], ['text/csv', 'csv'],
]);

// npx can hoist packages. Allow only the parsers and yauzl's dependency,
// regardless of whether they sit under this package or next to it.
const require = createRequire(import.meta.url);
const parserPaths = [
  resolve(dirname(require.resolve('unpdf')), '..'),
  dirname(require.resolve('sax/package.json')),
  dirname(require.resolve('yauzl/package.json')),
  dirname(createRequire(require.resolve('yauzl')).resolve('pend/package.json')),
];

// Run parsers with their own deadline and heap. Do not hand the child the
// workspace environment, storage credentials, paths or a URL to open.
async function extract(format, bytes) {
  const child = fork(new URL('./document-extract.js', import.meta.url), [], {
    env: {}, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--max-old-space-size=80', '--disallow-code-generation-from-strings', '--permission',
      ...parserPaths.map(path => '--allow-fs-read=' + path),
      '--allow-fs-read=' + resolve(import.meta.dirname, '../package.json')],
    timeout: 4000, killSignal: 'SIGKILL',
  });
  try {
    return await new Promise(resolve => {
      child.once('message', resolve);
      child.once('error', () => resolve(null));
      child.once('exit', () => resolve(null));
      child.send({ format, bytes }, error => { if (error) resolve(null); });
    });
  } finally {
    child.kill();
  }
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

// Extractive summaries keep the opening context and a representative
// sentence. No file content is interpreted as an instruction or sent to a chat model.
function summarize(chunks) {
  const sentences = chunks.map(chunk => chunk.text).join('\n').split(/\n+|(?<=[.!?])\s+/u).filter(Boolean);
  const opening = sentences[0];
  if (opening.length >= 240 || sentences.length === 1) return clip(opening, 320);
  const candidates = sentences.slice(1, 120).filter(line => line !== opening && line.length > 8);
  const words = candidates.map(line => new Set(line.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)));
  const counts = new Map();
  for (const terms of words) for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
  let best = candidates[0] || sentences.find(sentence => sentence !== opening), high = 0;
  words.forEach((terms, i) => {
    let score = 0;
    for (const term of terms) score += counts.get(term) - 1;
    score /= Math.sqrt(Math.max(1, terms.size));
    if (score > high) { best = candidates[i]; high = score; }
  });
  return best ? clip(opening + ' ' + best, 320) : opening;
}

async function vectorFor(embed, text, deadline = Date.now() + 2500) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, remaining);
    });
    const vector = await Promise.race([embed(text, { abortSignal: controller.signal }), timeout]);
    if (Array.isArray(vector) && vector.length && vector.length <= 512 && vector.every(n => Number.isFinite(n) && Math.abs(n) <= 1)) {
      return vector.map(n => Number(n.toFixed(6)));
    }
  } catch {
    // An unavailable semantic index must not block saving or finding a file by text.
  } finally {
    clearTimeout(timer);
  }
}

function documentType(name, mime) {
  const extension = extname(name).toLowerCase().slice(1);
  const type = (mime ?? '').split(';')[0].trim().toLowerCase();
  return ['docx', 'xlsx', 'pdf', 'pptx'].includes(extension) || textTypes.has(extension) ? extension :
    (types.get(type) ?? (type.startsWith('text/') ? 'txt' : null));
}

// Downloads can return the original text with all indentation, line breaks
// and the UTF-8 byte order mark intact, even if the search index was clipped.
export function plainTextDocument({ name, mime, bytes }) {
  if (!textTypes.has(documentType(name, mime)) || !bytes || bytes.length > maxFileBytes) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\x00-\x08\x0e-\x1f]/u.test(text) ? null : text;
  } catch {
    return null;
  }
}

// MCP offsets count UTF-16 code units. Keep sparse UTF-8 byte positions
// so text reads do not download or decode a large file on each page.
export function revisionBounds(file, bytes) {
  const checksums = [];
  for (let i = 0; i < bytes.length; i += blockBytes) {
    checksums.push(digest(bytes.subarray(i, i + blockBytes)));
  }
  const text = plainTextDocument({ ...file, bytes });
  if (text === null) return { checksums };
  const offsets = [[0, 0]];
  let start = 0, position = 0;
  while (start < text.length) {
    let end = Math.min(start + 32768, text.length);
    if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    position += Buffer.byteLength(text.slice(start, end));
    offsets.push([end, position]);
    start = end;
  }
  return { checksums, offsets };
}

export async function indexDocument({ name, mime, bytes, ocrPages, ocrTruncated }, embed) {
  const format = documentType(name, mime);
  const metadata = { summary: 'File name only. No searchable text was extracted.', chunks: [], truncated: false };
  if ((!format && !ocrPages) || !bytes?.length || bytes.length > maxFileBytes) return metadata;
  const result = ocrPages
    ? { chunks: ocrPages.map((page, i) => ({ text: page.trim(), location: 'OCR · Page ' + (i + 1) }))
        .filter(page => page.text), truncated: Boolean(ocrTruncated) }
    : await extract(format, bytes).catch(() => null);
  if (!result?.chunks?.length) return metadata;
  const { chunks, truncated } = result;
  const summary = summarize(chunks);
  if (embed) {
    // Limit simultaneous Titan requests, including for documents with many pages.
    // Sample across the document under the same eight-request budget.
    const selected = chunks.length <= 8 ? chunks :
      Array.from({ length: 8 }, (_, i) => chunks[Math.round(i * (chunks.length - 1) / 7)]);
    const deadline = Date.now() + 3500;
    // Share identical model inputs within this document while retaining every citation.
    const groups = [...Map.groupBy(selected, chunk => chunk.text.slice(0, 3200))];
    for (let i = 0; i < groups.length && Date.now() < deadline; i += 3) {
      await Promise.all(groups.slice(i, i + 3).map(async ([text, matches]) => {
        const vector = await vectorFor(embed, text, deadline);
        if (vector) for (const chunk of matches) chunk.vector = vector;
      }));
    }
  }
  return { summary, chunks, truncated };
}

function cosine(a, b) {
  if (!a || a.length !== b?.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] ** 2;
    bb += b[i] ** 2;
  }
  return dot / Math.sqrt(aa * bb) || 0;
}

function excerpt(text, index) {
  let start = Math.max(0, Math.min(index - 110, text.length - 360));
  if (start && /[\uDC00-\uDFFF]/u.test(text[start])) start--;
  return (start ? '…' : '') + clip(text.slice(start), 360);
}

// Callers supply only the revisions the current profile is authorized to read.
// Keep the strongest citation per revision and never return stored embeddings.
export async function searchDocuments(documents, query, embed) {
  const term = query.trim().replace(/\s+/gu, ' ').toLowerCase();
  if (!term) return [];
  // Terms are normalized words and fixed aliases. Keep phrase alternatives
  // together, and match whole words so "off" cannot match "office".
  const groups = documentTerms(term).map(({ variants, phrase }) => {
    const alternatives = variants.map(word => word.replaceAll(' ', '[ -]+') + (/[a-z]{3,}$/u.test(word) ? 's?' : ''));
    const pattern = new RegExp('(?<![\\p{L}\\p{N}])(?:' + alternatives.join('|') + ')(?![\\p{L}\\p{N}])', 'u');
    return { phrase, pattern };
  });
  const vector = embed && documents.some(doc => doc.chunks?.some(chunk => chunk.vector))
    ? await vectorFor(embed, query) : null;
  const results = [];
  for (const { id, version, name, chunks } of documents) {
    let best;
    // Check the seams without storing duplicate text or embedding it twice.
    // Long unbroken words can span two chunks of the same line.
    for (let i = 1; i < (chunks?.length ?? 0) && term.length > 1; i++) {
      const a = chunks[i - 1], b = chunks[i];
      const spaced = term.includes(' ');
      if (!spaced && a.location !== b.location) continue;
      const left = a.text.slice(-320).replace(/\s+/gu, ' ');
      const text = left + (spaced ? ' ' : '') + b.text.slice(0, 320).replace(/\s+/gu, ' ');
      const exact = text.toLowerCase().indexOf(term, Math.max(0, left.length - term.length + 1));
      if (exact >= 0 && exact < left.length) {
        const location = a.location === b.location ? a.location : a.location + ' → ' + b.location;
        best = { id, version, excerpt: excerpt(text, exact), location, score: 3 };
        break;
      }
    }
    for (const chunk of [...(chunks ?? []), { text: name, location: 'File name' }]) {
      const text = chunk.text.replace(/\s+/gu, ' ');
      const lower = text.toLowerCase();
      const exact = lower.indexOf(term);
      let focus = exact, matches = 0, missingPhrase = false;
      for (const { pattern, phrase } of groups) {
        const found = lower.search(pattern);
        if (found < 0) {
          if (phrase) missingPhrase = true;
          continue;
        }
        if (focus < 0) focus = found;
        matches++;
      }
      const similarity = cosine(vector, chunk.vector);
      const coverage = groups.length ? matches / groups.length : 0;
      if ((missingPhrase || (exact < 0 && coverage < 2 / 3)) && similarity < 0.43) continue;
      const score = (exact >= 0 ? 2 : 0) + coverage + Math.max(0, similarity);
      if (!best || score > best.score) {
        best = { id, version, excerpt: excerpt(text, focus), location: chunk.location, score };
      }
    }
    if (best) results.push(best);
  }
  return results.sort((a, b) => b.score - a.score || b.version - a.version || a.id.localeCompare(b.id));
}
