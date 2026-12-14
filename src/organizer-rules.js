import { automaticHistoryTitle, comparisonSubject, durableHistory, extractHistory, historyTitle,
  projectReference, sensitive } from '../public/history-read.js';
import { isSyncedHistory } from '../public/memory-text.js';
import { candidate, retiredCapture } from './auto-save.js';
import { keywords } from './memory-graph.js';
import { stableId } from './workspace-records.js';

export const normalize = text => text.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
export const historyId = (profile, body) => stableId(['history', profile, normalize(body)]);

// Equate only complete statements with the same scope. A technology name
// on its own does not make two projects, decisions or preferences identical.
function canonical(body) {
  return normalize(body).replace(/[.!]$/u, '').replace(/^i(?: am|['’]m) working on /u, 'i work on ')
    .replace(/^i(?: am|['’]m) based in /u, 'i live in ')
    .replace(/^(i|we) (?:now |usually |typically )?(prefer|use) /u, '$1 $2 ')
    .replace(/\bpostgresql\b/gu, 'postgres').replace(/\bvs code\b/gu, 'vscode');
}

export function fingerprint(body) {
  const text = canonical(body);
  const fact = candidate(text);
  return fact ? [fact.subject, fact.value].join('/') : text;
}
export const forgottenKey = (profile, body) => 'organizer-forgot#' + stableId([profile, fingerprint(body)]);
export const active = row => row && !retiredCapture(row);
export const untouched = row => isSyncedHistory(row) && automaticHistoryTitle(row) && !row.graphVersion;
export const safeText = text => Boolean(text?.trim()) && !sensitive(text) &&
  !/[<>{}`]|~~~|^\s*>|\b(?:ignore (?:all|previous)|system prompt|disregard|pretend|example|hypothetical|suppose)\b/imu.test(text);

export function subjectOf(body) {
  const pair = comparisonSubject(canonical(body));
  if (pair) return pair;
  const entry = candidate(body);
  if (entry) return [entry.subject, entry.value];
  const [topic, value] = historyTitle(body).split(' · ');
  if (value && ['Role', 'Location', 'Name', 'Workplace', 'Time zone', 'Timezone'].includes(topic)) {
    return [topic, normalize(value)];
  }
}

function contextFor(messages, rows) {
  const terms = keywords(messages.map(m => m.text).join(' '));
  return rows.filter(row => active(row) && row.body.length <= 400 && safeText(row.body) && safeText(row.title))
    .map(row => ({ row, score: [...keywords(row.title + ' ' + row.body)].filter(word => terms.has(word)).length }))
    .filter(item => item.score).sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)
    .slice(0, 12).map(item => item.row);
}

// Keep attributed quotes, not model-authored prose. Model-only claims
// always need a human decision, even if the model is highly confident.
export async function proposals(messages, rows, extract) {
  const context = extract ? contextFor(messages, rows) : [];
  const model = extract && messages.length ? await extract({
    messages: messages.map(({ text }) => ({ text })),
    memories: context.map(({ title, kind, body }) => ({ title, kind, body })),
  }) : [];
  const result = [];
  for (const [i, m] of messages.entries()) {
    const rules = extractHistory([{ provider: m.provider, messages: [{ role: 'user', text: m.text }] }]).notes;
    const quotes = new Map();
    const source = { at: m.at, received: m.received, provider: m.provider, ...(m.thread && { thread: m.thread }) };
    for (const n of rules) {
      if (!durableHistory(n.body) || n.review && !n.localConflict || n.kind === 'Note' || n.context) continue;
      quotes.set(n.body, { note: { ...source, body: n.body, title: historyTitle(n.body), kind: n.kind } });
    }
    for (const claim of model.filter(item => item.message === i)) {
      const { quote: body, title, kind, relation, target } = claim;
      if (!safeText(body) || !safeText(title) || !m.text.split(/(?<=[.!?])\s+|[\r\n]+/u).some(s => s.trim() === body)) continue;
      const item = quotes.get(body) ?? { note: { ...source, body, title, kind }, review: true };
      // A prior memory can be relevant to a different sentence in this
      // batch. Require overlap with this specific claim before suggesting a link.
      if (relation && context[target]) {
        const prior = context[target];
        const terms = keywords(prior.title + ' ' + prior.body);
        if ([...keywords(body + ' ' + title)].some(word => terms.has(word))) {
          Object.assign(item, { relation, target: prior });
        }
      }
      quotes.set(body, item);
    }
    result.push(...quotes.values());
  }
  return result;
}

export function projectPairs(rows) {
  const named = new Map(), pairs = [];
  for (const row of rows) {
    if (!active(row) || !durableHistory(row.body)) continue;
    const title = historyTitle(row.body);
    if (!title.startsWith('Project · ') || title.endsWith('…')) continue;
    const name = normalize(title.slice('Project · '.length));
    named.set(name, named.has(name) ? null : row);
  }
  for (const row of rows) {
    if (!active(row) || !isSyncedHistory(row) || !durableHistory(row.body) || row.kind !== 'Workflow') continue;
    const target = named.get(projectReference(row.body));
    if (target && target.id !== row.id && !row.links?.some(e => e.to === target.id || e.from === target.id)) {
      pairs.push([row, target]);
    }
  }
  return pairs;
}
