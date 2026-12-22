// Shared by the owner dashboard and the server's approval check. Every page
// contributes to the same index. Only summaries and fingerprints cross pages.
const retired = note => ['archived', 'superseded'].includes(note.status);
const titleKey = note => note.snippet.title.toLowerCase();

export function propose(a, b) {
  if (retired(a)) return;
  const from = a.snippet;
  if (!b) {
    if (a.status !== 'active') return;
    if (a.expired) return { key: a.signature, from, reason: 'Check the past date ' + a.expired, category: 'expired', priority: 50 };
    if (a.temporary && !a.neighbors.length) return { key: a.signature, from,
      reason: 'This synced note may be temporary or unclear outside its conversation.', category: 'temporary', priority: 45 };
    return;
  }
  const to = b.snippet;
  if (retired(b) || a.neighbors.includes(to.id) || b.neighbors.includes(from.id) || from.updatedAt < to.updatedAt) return;
  const duplicate = a.content === b.content;
  const different = a.fact && a.fact.subject === b.fact?.subject && a.fact.value !== b.fact.value;
  const sameTitle = titleKey(a) === titleKey(b) && a.title.length > 0;
  const changed = sameTitle && a.kind === b.kind && a.kind !== 'Note' && !duplicate;
  const conflict = Boolean(different || changed);
  const common = a.terms.filter(term => b.terms.includes(term));
  const titleMatch = common.some(term => a.title.includes(term) && b.title.includes(term));
  if (!duplicate && !conflict && !sameTitle && common.length < (titleMatch ? 2 : 3)) return;
  const reason = duplicate ? 'Duplicate text' : different ? 'Different values for ' + a.fact.subject.replaceAll('-', ' ')
    : changed ? 'Same title with different details' : sameTitle ? 'Same title' : 'Both mention ' + common.slice(0, 3).join(', ');
  return { key: a.signature + '.' + b.signature, from, to, reason, conflict,
    category: duplicate ? 'duplicate' : conflict ? 'conflict' : 'related',
    priority: conflict ? 100 : duplicate ? 75 : Math.min(40, common.length) + (sameTitle ? 5 : 0) };
}

export function reviewIndex(dismissed = new Set()) {
  const buckets = new Map();
  const notes = new Map();
  const proposals = [];
  const totals = new Map();
  let limited = false;
  function offer(item) {
    if (!item || dismissed.has(item.key)) return;
    const count = totals.get(item.category) ?? 0;
    if (count >= 500) { limited = true; return; }
    totals.set(item.category, count + 1);
    proposals.push(item);
  }
  function add(note) {
    const { id, updatedAt } = note.snippet;
    if (notes.has(id)) return;
    notes.set(id, { ...note.snippet, status: note.status, current: !retired(note) });
    if (retired(note)) return;
    offer(propose(note));
    const keys = ['body/' + note.content, 'title/' + titleKey(note)];
    if (note.fact) keys.push('subject/' + note.fact.subject);
    for (const term of note.terms) keys.push('word/' + term);
    // Bound work on common terms and repeated imports. Retain the first
    // example and recent peers, even if a large cluster spans many pages.
    const peers = new Set();
    for (const key of keys) {
      const bucket = buckets.get(key) ?? [];
      // A ubiquitous word is weak evidence. Exact content, subject and
      // title buckets remain eligible even when a whole project repeats it.
      if (key.startsWith('word/') && bucket.length >= 8) continue;
      for (const other of bucket) peers.add(other);
      if (bucket.length >= 8) bucket.splice(1, 1);
      bucket.push(note);
      buckets.set(key, bucket);
    }
    for (const peer of peers) {
      const newer = updatedAt > peer.snippet.updatedAt || (updatedAt === peer.snippet.updatedAt && id > peer.snippet.id);
      offer(newer ? propose(note, peer) : propose(peer, note));
    }
  }
  function results() {
    return { notes, proposals: proposals.sort((a, b) => b.priority - a.priority || b.from.updatedAt - a.from.updatedAt), limited };
  }
  return { add, results };
}

export function usageSummary(notes, events) {
  const current = [...notes.values()].filter(note => note.current);
  const opened = new Map(), returned = new Map(), inContext = new Map();
  const count = (map, id) => map.set(id, (map.get(id) ?? 0) + 1);
  for (const event of events) {
    if (event.memoryId) count(opened, event.memoryId);
    else for (const id of event.matches) {
      count(returned, id);
      if (event.delivery === 'context') count(inContext, id);
    }
  }
  const used = current.filter(row => opened.has(row.id) || returned.has(row.id));
  used.sort((a, b) => (opened.get(b.id) ?? 0) - (opened.get(a.id) ?? 0) || (returned.get(b.id) ?? 0) - (returned.get(a.id) ?? 0));
  return { current, opened, returned, inContext, used, unopened: current.filter(row => !opened.has(row.id)),
    unseen: current.filter(row => !opened.has(row.id) && !returned.has(row.id)) };
}
