import { automaticHistoryTitle, comparisonSubject, directPreference, durableHistory, extractHistory, historyTitle,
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
const forgotten = (profile, key) => 'organizer-forgot#' + stableId([profile, key]);
// Explicit Forget also applies to direct, non-model automatic saves.
export const forgetCaptureKey = (profile, body) => 'organizer-forgot#capture-' +
  stableId([profile, fingerprint(correctionText(body) ?? body)]);
export const forgottenKey = (profile, body) => forgotten(profile, fingerprint(body));

// Before direct preferences had subjects, forgetting one recorded the literal
// canonical text. Keep checking those opaque keys when revisiting old messages.
export function forgottenKeys(profile, body) {
  const text = canonical(body);
  const key = forgottenKey(profile, body);
  return [key, forgetCaptureKey(profile, body),
    ...(directPreference(text) || candidate(text)?.projectType ? [forgotten(profile, text)] : [])];
}
export const active = row => row && !retiredCapture(row);
export const untouched = row => isSyncedHistory(row) && automaticHistoryTitle(row) && !row.graphVersion;
export const safeText = text => Boolean(text?.trim()) && !sensitive(text) && !/\bmemrize check [a-z0-9]+-[a-f0-9]+-[a-f0-9]+\b/iu.test(text) &&
  !/[<>{}`]|~~~|^\s*>|\b(?:ignore (?:all|previous)|system prompt|disregard|pretend|example|hypothetical|suppose)\b/imu.test(text);

const directFacts = /^my (role|studio|company|team|job|hobby|specialty) (?:is|specializes in) (.+)$/u;
const activities = { teach: 'teaching', study: 'studies', write: 'writing', design: 'design', 'specialize in': 'specialty' };

// Repeated captures from one transcript, an inbox retry and an attachment
// never count as independent support. Verify the complete caption against
// the statement, including the subject. A shared substring isn't enough.
export function corroborates(first, next) {
  if (!first.thread || !next.thread || first.thread === next.thread || first.archive || next.archive ||
      !first.messageId || !next.messageId || first.messageId === next.messageId || first.at === next.at ||
      first.kind !== 'Fact' || next.kind !== 'Fact' || normalize(first.title) !== normalize(next.title) ||
      normalize(first.body) !== normalize(next.body) || !safeText(next.body)) return false;
  const body = normalize(next.body).replace(/[.!]$/u, '');
  if (/\b(?:if|could|would|maybe|might|want|need|today|yesterday|now|temporar\w*|not|never|instead|no|please|currently|this|that|it|something|anything|should|think|example|suppose|tomorrow|tonight|until|but|or)\b/u.test(body)) return false;
  const direct = directFacts.exec(body);
  const activity = /^i (teach|study|write|design|specialize in) (.+)$/u.exec(body);
  if (!direct && !activity) return false;
  const [, verb, value] = direct ?? activity;
  const label = direct ? verb : activities[verb];
  return value.length >= 3 && /^[\p{L}][\p{L}\p{M}'’-]*(?: [\p{L}\p{M}'’-]+){0,5}$/u.test(value) &&
    normalize(next.title) === label + ' · ' + value;
}

// Recognize only explicit first-person changes to single-valued facts.
// Classify the original sentence, never a model's proposed paraphrase.
export function correctionText(body) {
  const text = normalize(body);
  if (/^i now (?:prefer|live in|work as) /u.test(text)) return text.replace('i now ', 'i ');
  if (/^my favou?rite (?:editor|language|colou?r) is now /u.test(text)) return text.replace(' is now ', ' is ');
}

export function explicitCorrection(message, note, prior) {
  const plain = correctionText(note.body);
  if (!plain || !message.editor || message.text.trim() !== note.body || note.at < message.editor.createdAt ||
      note.at <= prior.updatedAt || note.at > Date.now() || !safeText(note.body) || !safeText(prior.body)) return false;
  const next = candidate(plain), old = candidate(correctionText(prior.body) ?? prior.body);
  if (!old || next?.subject !== old.subject || next.value === old.value || next.input.kind !== note.kind ||
      prior.kind !== note.kind || !['color-scheme', 'favorite-editor', 'favorite-language', 'favorite-color',
        'home-city', 'occupation'].includes(next.subject)) return false;
  if (/\b(?:no|never|fictional|maybe|except|unless|soon|yet|would|could|for|while|during|until|sometimes|only|instead)\b/u.test(plain)) return false;
  return prior.source === 'agent' && prior.version === 1 && prior.sourceLabel.endsWith(' · Sync · Memory organizer')
    && !prior.graphVersion && !prior.links?.length && (prior.status ?? 'active') === 'active';
}

export function subjectOf(body) {
  body = correctionText(body) ?? body;
  const entry = candidate(body);
  if (entry?.projectType) return [entry.subject, entry.value];
  const pair = comparisonSubject(canonical(body));
  if (pair) return pair;
  if (entry) return [entry.subject, entry.value];
  const [topic, value] = historyTitle(body).split(' · ');
  if (value && ['Role', 'Location', 'Name', 'Workplace', 'Time zone', 'Timezone'].includes(topic)) {
    return [topic, normalize(value)];
  }
  const explicit = directFacts.exec(canonical(body));
  if (explicit) return [explicit[1], explicit[2]];
}

function contextFor(messages, rows) {
  const terms = keywords(messages.map(m => m.text).join(' '));
  return rows.filter(row => active(row) && row.body.length <= 400 && safeText(row.body) && safeText(row.title))
    .map(row => ({ row, score: [...keywords(row.title + ' ' + row.body)].filter(word => terms.has(word)).length }))
    .filter(item => item.score).sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)
    .slice(0, 12).map(item => item.row);
}

// Only retain verbatim claims. A prediction alone cannot authorize a save.
export async function proposals(messages, rows, extract, modelOnly = false) {
  const context = extract ? contextFor(messages, rows) : [];
  const model = extract && messages.length ? await extract({
    messages: messages.map(({ text }) => ({ text })),
    memories: context.map(({ title, kind, body }) => ({ title, kind, body })),
  }) : [];
  const result = [];
  for (const [i, m] of messages.entries()) {
    const rules = modelOnly ? [] : extractHistory([{ provider: m.provider, messages: [{ role: 'user', text: m.text }] }]).notes;
    const quotes = new Map();
    const source = { at: m.at, received: m.received, provider: m.provider,
      ...(m.thread && { thread: m.thread, messageId: m.id }), ...(m.archive && { archive: m.archive }) };
    // Only the authorized direct-capture path sets this marker. A transcript
    // or a model suggestion cannot opt itself into automatic project writes.
    if (m.projectCapture && !modelOnly) {
      const entry = candidate(m.text);
      if (entry?.projectType) result.push({ message: i, note: { ...source, ...entry.input } });
      continue;
    }
    for (const n of rules) {
      if (!durableHistory(n.body) || n.review && !n.localConflict || n.kind === 'Note' || n.context) continue;
      quotes.set(n.body, { note: { ...source, body: n.body, title: historyTitle(n.body), kind: n.kind } });
    }
    for (const claim of model.filter(item => item.message === i)) {
      const { quote: body, title, kind, relation, target } = claim;
      if (!safeText(body) || !safeText(title) || !m.text.split(/(?<=[.!?])\s+|[\r\n]+/u).some(s => s.trim() === body)) continue;
      // A possible connection doesn't make a clear statement uncertain.
      // Keep changes to existing facts, possible duplicates and incomplete
      // model responses out of automatic recall.
      const item = quotes.get(body) ?? { note: { ...source, body, title, kind }, review: !modelOnly };
      // If the same sentence occurs twice, retain the more cautious decision.
      if (modelOnly && (claim.review !== false || relation && !['part_of', 'related_to'].includes(relation))) item.review = true;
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
    if (m.archive) for (const item of quotes.values()) item.review = true;
    for (const item of quotes.values()) result.push({ message: i, ...item });
  }
  return result;
}

export function projectPairs(rows) {
  const named = new Map(), pairs = [];
  for (const row of rows) {
    if (!active(row)) continue;
    const entry = candidate(row.body);
    const title = entry?.projectType === 'start' && row.title === entry.input.title ? row.title
      : durableHistory(row.body) ? historyTitle(row.body) : '';
    if (!title.startsWith('Project · ') || title.endsWith('…')) continue;
    const name = normalize(title.slice('Project · '.length));
    named.set(name, named.has(name) ? null : row);
  }
  for (const row of rows) {
    if (!active(row) || !isSyncedHistory(row) || row.kind !== 'Workflow') continue;
    const entry = candidate(row.body);
    const project = entry?.projectType && row.title === entry.input.title ? normalize(entry.projectName)
      : durableHistory(row.body) ? projectReference(row.body) : null;
    const target = named.get(project);
    if (target && target.id !== row.id && !row.links?.some(e => e.to === target.id || e.from === target.id)) {
      pairs.push([row, target]);
    }
  }
  return pairs;
}
