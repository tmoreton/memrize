import { extractHistory, parseHistory, sensitive, privacyReasons, redactForReview } from './history-read.js';
import { historyName, readEntries } from './history-archive.js';

import { openReview, reviewFormat } from './history-review.js';
export { compareHistory, reviewFile } from './history-review.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fileLimit = 3 * 1024 * 1024;
const modes = ['memories', 'conversations', 'files'];

export async function readHistoryFiles(files) {
  const entries = await readEntries([...files]);
  if (entries.length === 1 && !entries[0].archive && /\.json$/iu.test(entries[0].name)) {
    const bytes = entries[0].bytes;
    if (bytes.length <= 32 * 1024 * 1024 && /^\s*\{/u.test(new TextDecoder().decode(bytes.slice(0, 64)))) {
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Original loader reports invalid input. */ }
      if (data?.format === reviewFormat) return openReview(data);
    }
  }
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
  if (input.reviewPlan) return input.reviewPlan;
  const cache = new WeakMap();
  const analytics = { eligible: 0, withheld: 0, reasons: {} };
  const threads = input.map(thread => {
    const flagged = sensitive(thread.title);
    let excluded = false;
    const messages = thread.messages.map(m => {
      const reasons = privacyReasons(m.text);
      const inherited = m.role !== 'user' && excluded;
      if (m.role === 'user') excluded = reasons.length > 0;
      if (inherited) reasons.push('Reply to a withheld prompt');
      if (flagged) reasons.push('Private source title');
      const hidden = reasons.length > 0;
      analytics[hidden ? 'withheld' : 'eligible']++;
      for (const key of reasons) analytics.reasons[key] = (analytics.reasons[key] ?? 0) + 1;
      return { ...m, sensitive: hidden, inherited, reasons, selected: !hidden,
        files: (m.files ?? []).map(f => filePlan(f, cache)) };
    });
    return { ...thread, messages, sensitive: flagged, selected: !flagged };
  });
  // Never let a hidden excerpt participate in deduplication or graph inference.
  const safe = threads.map(t => ({ ...t, messages: t.messages.map(m => m.sensitive ? { ...m, text: '', files: [] } : m) }));
  const { notes, links } = extractHistory(safe);
  for (const note of notes) {
    note.sensitive = threads[note.thread].messages[note.message].sensitive || sensitive(note.body) || sensitive(note.title);
    note.selected = !note.sensitive && !note.review;
  }
  for (const link of links) {
    link.selected = false;
    link.sensitive = notes[link.from].sensitive || notes[link.to].sensitive;
  }
  // A sanitized excerpt is a separate review item. The source message and
  // its replies remain blocked, even after the user approves the excerpt.
  const seen = new Set(notes.map(n => normalize(n.body)));
  for (const [thread, t] of threads.entries()) {
    if (t.sensitive) continue;
    for (const [message, m] of t.messages.entries()) {
      if (!m.sensitive || m.role !== 'user') continue;
      const text = redactForReview(m.text);
      if (!text || text === m.text || sensitive(text)) continue;
      const reduced = { provider: t.provider, title: '', messages: [{ role: 'user', text, at: m.at, files: [] }] };
      for (const n of extractHistory([reduced]).notes) {
        const key = normalize(n.body);
        if (sensitive(n.body) || sensitive(n.title) || seen.has(key)) continue;
        seen.add(key);
        notes.push({ ...n, thread, message, selected: false, sensitive: false, review: true, redacted: true,
          confidence: 'low', reason: 'Check the wording after private details were removed.' });
      }
    }
  }
  return { mode, threads, notes, links, analytics };
}

const normalize = text => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();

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

export async function applyHistory(plan, send, { active = () => true, progress = () => {}, sync = false, merge } = {}) {
  const { mode, notes, threads, links } = plan;
  if (!modes.includes(mode)) throw new Error('Choose an import mode.');
  const counts = { notes: 0, files: 0, messages: 0, links: 0, skipped: 0 };
  const enabled = t => t.selected && !t.sensitive;
  const chosen = notes.filter(n => enabled(threads[n.thread]) && enabled(n) &&
    !(sync && (plan.bundle || n.review || n.model || n.redacted || n.context || n.merge)));
  const selected = plan.bundle || mode === 'memories' ? [] : threads.filter(enabled);
  const targets = new Set(), bodies = new Map(), repeated = new Map();
  for (const n of chosen) {
    if (sensitive(n.body) || sensitive(n.title) || (threads[n.thread].messages[n.message].sensitive && !n.redacted)) {
      throw new Error('Remove private details before saving.');
    }
    const key = normalize(n.body);
    const previous = bodies.get(key);
    if (previous) {
      if (previous.merge || n.merge) throw new Error('Review overlapping merges before saving.');
      repeated.set(n, previous);
    } else bodies.set(key, n);
    if (!n.merge) continue;
    const match = plan.records?.get(key);
    if (!merge || !n.merge.version || (match && match.id !== n.merge.id) || targets.has(n.merge.id) ||
        plan.records?.get(normalize(n.merge.body))?.id !== n.merge.id) throw new Error('Review overlapping merges before saving.');
    targets.add(n.merge.id);
  }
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
  const ids = new Map(), references = new Map(), sessionTitles = new Map();
  function remember(n, id) {
    if (!id) return;
    ids.set(n, id);
    for (const ref of n.occurrences ?? [n]) {
      const thread = threads[ref.thread];
      const message = thread.messages[ref.message];
      // Only name an untitled coding session after a selected note whose
      // actual user message will also be sent. Never promote review text,
      // a private source, a path or the first raw prompt to a session title.
      if (!sessionTitles.has(thread) && enabled(message) && message.role === 'user' && !n.review &&
          !n.redacted && !n.context && !n.model && n.title.includes(' · ') && n.title.length <= 100 &&
          ['Codex', 'Claude Code'].includes(thread.provider) &&
          /^(?:Codex|Claude Code) session(?: · [\d:T-]+Z)?$/u.test(thread.title)) {
        sessionTitles.set(thread, n.title + ' · ' + thread.provider);
      }
      if (!references.has(message)) references.set(message, new Set());
      references.get(message).add(id);
    }
  }
  const pending = [];
  for (const n of chosen) {
    if (repeated.has(n)) continue;
    if (!active()) throw new Error('Import stopped. Retry to continue.');
    if (n.merge) {
      const key = JSON.stringify([n.merge.id, n.title, n.kind, n.body]);
      if (n.committed && n.committed !== key) throw new Error('Reopen the review to change a completed merge.');
      if (!n.committed) {
        const id = await merge(n.merge, n);
        if (id !== n.merge.id) throw new Error('Review the merge target.');
        n.committed = key;
        counts.merged = (counts.merged ?? 0) + 1;
      } else counts.skipped++;
      remember(n, n.merge.id);
    } else if (n.duplicate && normalize(n.body) === normalize(n.duplicate.body)) {
      remember(n, n.duplicate.id);
      counts.reused = (counts.reused ?? 0) + 1;
    } else {
      pending.push(n);
      continue;
    }
    advance(1);
  }
  for (let start = 0; start < pending.length; start += 20) {
    const batch = pending.slice(start, start + 20);
    const response = await post({ action: 'notes', notes: batch.map(n => {
      const parent = threads[n.thread];
      return { title: n.title, body: n.body, kind: n.kind, provider: parent.provider, at: parent.messages[n.message].at };
    }) });
    counts.notes += response.added;
    if (response.staged) counts.staged = (counts.staged ?? 0) + response.staged;
    counts.skipped += batch.length - response.added - (response.staged ?? 0);
    batch.forEach((n, i) => remember(n, response.ids[i]));
    advance(batch.length);
  }
  for (const [n, first] of repeated) {
    remember(n, ids.get(first));
    counts.skipped++;
    advance(1);
  }
  for (const edge of edges) {
    const from = ids.get(notes[edge.from]), to = edge.existing?.id ?? ids.get(notes[edge.to]);
    if (from && to && from !== to) {
      const { added } = await post({ action: 'link', from, to, type: edge.type });
      counts.links += added;
      if (!added) counts.skipped++;
    } else counts.skipped++;
    advance(1);
  }
  const uploaded = new WeakMap();
  for (const thread of selected) {
    const { provider } = thread;
    const title = sessionTitles.get(thread) ?? thread.title;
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
        if (!f.selected || !f.available || (f.sensitive && (sync || f.text != null || sensitive(f.name)))) continue;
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
