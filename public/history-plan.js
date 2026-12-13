import { extractHistory, parseHistory, sensitive } from './history-read.js';
import { historyName, readEntries } from './history-archive.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fileLimit = 3 * 1024 * 1024;
const modes = ['memories', 'conversations', 'files'];

export async function readHistoryFiles(files) {
  const entries = await readEntries([...files]);
  const threads = [], extras = new Map();
  function parse(entry) {
    try {
      for (const thread of parseHistory(entry.name, decoder.decode(entry.bytes))) threads.push(thread);
    } catch (error) {
      throw new Error(entry.name + ' — ' + error.message);
    }
  }
  for (const entry of entries) {
    if (historyName(entry.name)) parse(entry);
    else extras.set(entry.name, extras.has(entry.name) ? null : entry);
  }
  // Uploaded attachments are matched only by an unambiguous basename. A
  // transcript path, sandbox link or URL is never a request to open a file.
  const refs = new Set(threads.flatMap(t => t.messages.flatMap(m => m.files.map(f => f.name))));
  for (const entry of entries) {
    if (!entry.archive && !historyName(entry.name) && !refs.has(entry.name) &&
        /\.(json|txt|md|markdown)$/iu.test(entry.name)) parse(entry);
  }
  if (!threads.length) throw new Error('No readable conversations or notes found. Select the original export or a session file.');
  for (const thread of threads) for (const message of thread.messages) for (const f of message.files) {
    const sidecar = extras.get(f.name);
    if (sidecar) {
      delete f.text;
      f.bytes = sidecar.bytes;
      f.mime = sidecar.mime;
    } else if (f.text) {
      // A provider's extracted text cannot restore original PDF or image bytes.
      f.name = f.name.slice(0, 165) + '.extracted.txt';
      f.mime = 'text/plain';
    }
  }
  return threads;
}

function filePlan(f, cache) {
  const bytes = f.bytes ?? (f.text ? encoder.encode(f.text) : undefined);
  if (bytes && cache.has(bytes)) return { ...f, ...cache.get(bytes), sensitive: sensitive(f.name) || cache.get(bytes).sensitive };
  const size = bytes?.length ?? 0;
  let text;
  if (size && size <= fileLimit) {
    try { text = decoder.decode(bytes); } catch { /* Binary files need manual selection. */ }
  }
  const preview = { text, bytes, size, available: size > 0 && size <= fileLimit,
    sensitive: text == null || sensitive(text), selected: false };
  if (bytes) cache.set(bytes, preview);
  return { ...f, ...preview, sensitive: sensitive(f.name) || preview.sensitive };
}

export function planHistory(input, mode = 'memories') {
  if (!modes.includes(mode)) throw new Error('Choose an import mode.');
  const cache = new WeakMap();
  const threads = input.map(thread => {
    const flagged = sensitive(thread.title);
    let excluded = false;
    const messages = thread.messages.map(m => {
      if (m.role === 'user') excluded = sensitive(m.text);
      const hidden = flagged || excluded || sensitive(m.text);
      return { ...m, sensitive: hidden, selected: !hidden, files: (m.files ?? []).map(f => filePlan(f, cache)) };
    });
    return { ...thread, messages, sensitive: flagged, selected: !flagged };
  });
  const { notes, links } = extractHistory(threads);
  for (const note of notes) {
    note.sensitive = threads[note.thread].messages[note.message].sensitive || sensitive(note.body) || sensitive(note.title);
    note.selected = !note.sensitive && !note.review;
  }
  for (const link of links) {
    link.selected = false;
    link.sensitive = notes[link.from].sensitive || notes[link.to].sensitive;
  }
  return { mode, threads, notes, links };
}

async function hash(parts) {
  if (!globalThis.crypto?.subtle) throw new Error('Use HTTPS or localhost for history import.');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function base64(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(raw);
}

function* splitMessage(value) {
  let offset = 0;
  while (offset < value.length) {
    let end = offset + 8000;
    if (/[\uD800-\uDBFF]/u.test(value[end - 1])) end--;
    const part = value.slice(offset, end);
    if (part.trim()) yield part;
    offset = end;
  }
}

export async function applyHistory(plan, send, { active = () => true, progress = () => {}, sync = false } = {}) {
  const { mode, notes, threads, links } = plan;
  if (!modes.includes(mode)) throw new Error('Choose an import mode.');
  const counts = { notes: 0, files: 0, messages: 0, links: 0, skipped: 0 };
  const enabled = t => t.selected && !(sync && t.sensitive);
  const chosen = notes.filter(n => enabled(threads[n.thread]) && enabled(n) && !(sync && n.review));
  const selected = mode === 'memories' ? [] : threads.filter(enabled);
  const edges = sync ? [] : links.filter(enabled);
  const total = chosen.length + selected.length + edges.length;
  let done = 0;
  const post = async body => {
    if (!active()) throw new Error('Import stopped. Retry to continue.');
    return send(body);
  };
  function advance(n) {
    done += n;
    progress({ done, total });
  }
  advance(0);
  const ids = new Map(), references = new Map();
  for (let start = 0; start < chosen.length; start += 20) {
    const batch = chosen.slice(start, start + 20);
    const response = await post({ action: 'notes', notes: batch.map(n => {
      const parent = threads[n.thread];
      return { title: n.title, body: n.body, kind: n.kind, provider: parent.provider, at: parent.messages[n.message].at };
    }) });
    counts.notes += response.added;
    counts.skipped += batch.length - response.added;
    batch.forEach((n, i) => {
      const id = response.ids[i];
      if (!id) return;
      ids.set(n, id);
      const message = threads[n.thread].messages[n.message];
      if (!references.has(message)) references.set(message, new Set());
      references.get(message).add(id);
    });
    advance(batch.length);
  }
  for (const edge of edges) {
    const from = ids.get(notes[edge.from]), to = ids.get(notes[edge.to]);
    if (from && to && from !== to) {
      const { added } = await post({ action: 'link', from, to, type: edge.type });
      counts.links += added;
      if (!added) counts.skipped++;
    } else counts.skipped++;
    advance(1);
  }
  const uploaded = new WeakMap();
  for (const thread of selected) {
    const { provider, title } = thread;
    const key = await hash([provider, thread.key]);
    let messages = [], size = 0, refs = 0;
    async function flush() {
      if (!messages.length) return;
      const result = await post({ action: 'messages', provider, key, title, messages });
      counts.messages += result.added;
      counts.skipped += messages.length - result.added;
      messages = [];
      size = refs = 0;
    }
    for (const m of thread.messages) {
      if (!enabled(m)) continue;
      const memoryIds = [...(references.get(m) ?? [])].slice(0, 12);
      const files = [];
      if (mode === 'files') for (const f of m.files) {
        if (!enabled(f) || !f.available) continue;
        if (files.length >= 12) throw new Error('Select at most 12 files for each message.');
        if (!uploaded.has(f.bytes)) {
          const result = await post({ action: 'file', provider, at: m.at, name: f.name,
            mime: f.mime || 'application/octet-stream', data: base64(f.bytes), memoryIds });
          counts.files += result.added;
          if (!result.added) counts.skipped++;
          uploaded.set(f.bytes, result.file);
        }
        const file = uploaded.get(f.bytes);
        if (file) files.push({ ...file, role: f.role });
      }
      let index = 0;
      for (const text of splitMessage(m.text)) {
        const id = await hash([key, m.key, m.role, index++, text]);
        const message = { key: id, text, role: m.role, at: m.at, files, memoryIds };
        const length = encoder.encode(JSON.stringify(message)).length;
        const n = files.length + memoryIds.length;
        if (size + length > 112 * 1024 || messages.length >= 20 || refs + n > 48) await flush();
        messages.push(message);
        size += length;
        refs += n;
      }
    }
    await flush();
    advance(1);
  }
  return counts;
}
