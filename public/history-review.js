// Review files carry suggestions and attribution, never credentials, raw
// transcripts, attachments, server IDs, instructions to merge, or approvals.
import { comparisonSubject, historyTitle, projectReference, relationships, sensitive } from './history-read.js';

export const reviewFormat = 'memrize-history-review-v1';
const kinds = ['Fact', 'Preference', 'Workflow', 'Note'];
const sources = ['Claude', 'ChatGPT', 'Claude Code', 'Codex', 'Markdown'];
const normal = value => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const valid = (value, size) => typeof value === 'string' && value.trim() && value.length <= size &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) && !sensitive(value);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const invalid = () => new Error('Invalid or unsafe review file. Generate a fresh review on this computer.');

function statistics(input) {
  const { eligible, withheld, reasons = {} } = input ?? {};
  if (![eligible, withheld].every(natural) || Object.keys(reasons).length > 64) throw invalid();
  const labels = Object.entries(reasons);
  if (labels.some(([label, count]) => label.length > 80 || !natural(count))) throw invalid();
  return { eligible, withheld, reasons: Object.fromEntries(labels) };
}

export function reviewFile(plan) {
  const items = [], seen = new Set();
  for (const n of plan.notes) {
    const thread = plan.threads[n.thread], m = thread.messages[n.message];
    if (n.sensitive || n.duplicate || thread.sensitive || (m.sensitive && !n.redacted) ||
        !valid(n.body, 4000) || !valid(historyTitle(n.body), 120) || seen.has(normal(n.body))) continue;
    seen.add(normal(n.body));
    items.push({ body: n.body, kind: n.kind, category: n.category, confidence: n.confidence ?? 'low',
      provider: thread.provider, source: n.thread, message: n.message, role: m.role, at: m.at ?? null,
      redacted: !!n.redacted, model: !!n.model, context: !!n.context });
  }
  const result = { format: reviewFormat, analytics: statistics(plan.analytics), items };
  if (items.length > 10000 || new TextEncoder().encode(JSON.stringify(result)).length > 32 * 1024 * 1024) {
    throw new Error('Choose fewer sources for a single review.');
  }
  return result;
}

export function openReview(data) {
  if (data?.format !== reviewFormat || !Array.isArray(data.items) || data.items.length > 10000) throw invalid();
  const groups = new Map(), threads = [], notes = [];
  for (const row of data.items) {
    if (!row || !sources.includes(row.provider) || !natural(row.source) || !natural(row.message) ||
        !['user', 'assistant'].includes(row.role) || !valid(row.body, 4000) || !valid(historyTitle(row.body), 120) ||
        !kinds.includes(row.kind) || !valid(row.category, 50) || !['low', 'medium', 'high'].includes(row.confidence) ||
        (row.at !== null && (!natural(row.at) || row.at > 8640000000000000))) throw invalid();
    const { provider, source, role, at, body, kind, category, confidence } = row;
    const key = provider + '/' + source;
    if (!groups.has(key)) {
      groups.set(key, threads.length);
      threads.push({ title: provider + ' · Source ' + (source + 1), key, provider, selected: true, messages: [] });
    }
    const thread = groups.get(key);
    const message = threads[thread].messages.push({ role, at, selected: false, text: '', files: [], key: row.message }) - 1;
    const redacted = row.redacted === true, model = row.model === true, context = row.context === true;
    const reason = redacted ? 'Private details removed on this device' : model ? 'Selected by the local model' :
      context ? 'Inferred from an exchange' : role === 'assistant' ? 'Assistant suggestion' : 'Local suggestion';
    notes.push({ body, title: historyTitle(body), category, kind, confidence, thread, message,
      model, redacted, context, reason, review: true, selected: false, sensitive: false });
  }
  const links = relationships(notes, threads).map(link => ({ ...link, selected: false, sensitive: false }));
  // Keep the untrusted file separate from ordinary conversation inputs.
  const plan = { threads, notes, links, mode: 'memories', bundle: true, analytics: statistics(data.analytics) };
  Object.defineProperty(threads, 'reviewPlan', { value: plan });
  return threads;
}

const stop = new Set('that have with from this when always should project would could want please need using will prefer team decided like your'.split(' '));
const terms = text => new Set((normal(text).match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(term => !stop.has(term)));
const comparable = text => normal(text).replace(/[.!]$/u, '').replace(/[’‘]/gu, "'");

// Records are fetched from the selected profile. Never accept remote IDs
// from an import file or send candidate text to the server for comparison.
export function compareHistory(plan, records) {
  const byBody = new Map(), bySubject = new Map(), termsById = new Map(), byTerm = new Map();
  const projects = new Map();
  for (const row of records) {
    if (typeof row.body !== 'string' || !row.id) continue;
    byBody.set(normal(row.body), row);
    if (row.status === 'archived' || row.status === 'superseded' || sensitive(row.body) || sensitive(row.title)) continue;
    const pair = comparisonSubject(row.body);
    if (row.title?.startsWith('Project · ') && !row.title.endsWith('…')) {
      projects.set(row.title.slice('Project · '.length).toLowerCase(), row);
    }
    if (pair) bySubject.set(pair[0], { value: pair[1], row });
    const words = terms(row.body);
    termsById.set(row.id, words);
    for (const word of words) {
      if (!byTerm.has(word)) byTerm.set(word, []);
      const rows = byTerm.get(word);
      if (rows.length < 64) rows.push(row);
    }
  }
  plan.records = byBody;
  plan.links = plan.links.filter(l => !l.existing);
  for (const [from, n] of plan.notes.entries()) {
    if (n.sensitive) continue;
    const match = byBody.get(normal(n.body));
    if (match) {
      n.duplicate = match;
      n.selected = false;
      continue;
    }
    const pair = comparisonSubject(n.body), prior = pair && bySubject.get(pair[0]);
    const project = projects.get(projectReference(n.body));
    const words = terms(n.body), scores = new Map();
    for (const word of words) for (const row of byTerm.get(word) ?? []) scores.set(row, (scores.get(row) ?? 0) + 1);
    let best, shared = 0, score = 0;
    for (const [row, count] of scores) {
      const ratio = count / (words.size + termsById.get(row.id).size - count);
      if (ratio > score) { best = row; score = ratio; shared = count; }
    }
    if (prior && prior.value !== pair[1]) {
      n.conflict = prior.row;
      plan.links.push({ from, existing: prior.row, type: 'contradicts', selected: false });
    } else if (best && (comparable(n.body) === comparable(best.body) || shared >= 2 && score >= 0.72)) {
      n.similar = best;
    } else if (project && !n.title.startsWith('Project · ')) {
      plan.links.push({ from, existing: project, type: 'related_to', selected: false });
    } else if (shared >= 2 && score >= 0.25) {
      plan.links.push({ from, existing: best, type: 'related_to', selected: false });
    }
    if (n.similar || n.conflict) {
      n.review = true;
      n.selected = false;
      n.reason = n.conflict ? 'Check against the saved value' : 'Similar to a saved memory';
    }
  }
  return plan;
}
