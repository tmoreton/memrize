import { fork } from 'node:child_process';
import { extname, resolve } from 'node:path';
import { candidateTerms, searchTerms } from './workspace-records.js';

const textTypes = new Set(('txt md markdown mdx rst csv tsv log json jsonl ndjson yaml yml toml ini xml html htm css scss ' +
  'js jsx ts tsx cjs mjs py rb php go rs swift java kt c cc cpp h hpp cs sql sh bash zsh ps1 lua r scala diff patch').split(' '));
const types = new Map([
  ['application/pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/json', 'json'], ['application/xml', 'xml'], ['text/csv', 'csv'],
]);

// Run parsers with their own deadline and heap. Do not hand the child the
// workspace environment, storage credentials, paths or a URL to open.
async function extract(format, bytes) {
  const child = fork(new URL('./document-extract.js', import.meta.url), [], {
    env: {}, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--max-old-space-size=80', '--disallow-code-generation-from-strings', '--permission',
      '--allow-fs-read=' + resolve(import.meta.dirname, '../node_modules'),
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
  return ['docx', 'xlsx', 'pdf'].includes(extension) || textTypes.has(extension) ? extension :
    (types.get(type) ?? (type.startsWith('text/') ? 'txt' : null));
}

// Downloads can return the original text with all indentation, line breaks
// and the UTF-8 byte order mark intact, even if the search index was clipped.
export function plainTextDocument({ name, mime, bytes }) {
  if (!textTypes.has(documentType(name, mime)) || !bytes || bytes.length > 3 * 1024 * 1024) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\x00-\x08\x0e-\x1f]/u.test(text) ? null : text;
  } catch {
    return null;
  }
}

export async function indexDocument({ name, mime, bytes }, embed) {
  const format = documentType(name, mime);
  const metadata = { summary: 'File name only. No searchable text was extracted.', chunks: [], truncated: false };
  if (!format || !bytes?.length || bytes.length > 3 * 1024 * 1024) return metadata;
  const result = await extract(format, bytes).catch(() => null);
  if (!result?.chunks?.length) return metadata;
  const { chunks, truncated } = result;
  const summary = summarize(chunks);
  if (embed) {
    // Limit simultaneous Titan requests, including for documents with many pages.
    const deadline = Date.now() + 4500;
    for (let i = 0; i < chunks.length && Date.now() < deadline; i += 3) {
      await Promise.all(chunks.slice(i, i + 3).map(async chunk => {
        const vector = await vectorFor(embed, chunk.text, deadline);
        if (vector) chunk.vector = vector;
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
  const term = query.trim().toLowerCase();
  if (!term) return [];
  const groups = searchTerms(term).map(word => candidateTerms([word]));
  const vector = embed && documents.some(doc => doc.chunks?.some(chunk => chunk.vector))
    ? await vectorFor(embed, query) : null;
  const results = [];
  for (const { id, version, name, chunks } of documents) {
    let best;
    for (const chunk of [...(chunks ?? []), { text: name, location: 'File name' }]) {
      const lower = chunk.text.toLowerCase();
      const exact = lower.indexOf(term);
      let focus = exact, matches = 0;
      for (const variants of groups) {
        const found = variants.map(word => lower.indexOf(word)).find(offset => offset >= 0);
        if (found === undefined) continue;
        if (focus < 0) focus = found;
        matches++;
      }
      const similarity = cosine(vector, chunk.vector);
      const coverage = groups.length ? matches / groups.length : 0;
      if (exact < 0 && coverage < 2 / 3 && similarity < 0.43) continue;
      const score = (exact >= 0 ? 2 : 0) + coverage + Math.max(0, similarity);
      if (!best || score > best.score) {
        best = { id, version, excerpt: excerpt(chunk.text, focus), location: chunk.location, score };
      }
    }
    if (best) results.push(best);
  }
  return results.sort((a, b) => b.score - a.score || b.version - a.version || a.id.localeCompare(b.id));
}
