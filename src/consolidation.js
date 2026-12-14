import { z } from 'zod';
import { id } from './contracts.js';
import { extractWithBedrock } from './consolidation-model.js';
import { records, FileError } from './file-storage.js';
import { stableId } from './workspace-records.js';
import { sameRevision } from './trash.js';
import { day, expire, inboxKey, messageCount, organizerState, registryKey, unavailable } from './organizer-inbox.js';
import { active, fingerprint, forgottenKey, historyId, projectPairs, proposals, safeText, subjectOf, untouched } from './organizer-rules.js';
import { organizerWrites, stale } from './organizer-writes.js';
import { durableHistory } from '../public/history-read.js';

const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings'), enabled: z.boolean(), model: z.boolean(),
    retentionDays: z.union([z.literal(1), z.literal(7), z.literal(30)]) }),
  z.strictObject({ action: z.literal('run') }),
  z.strictObject({ action: z.enum(['accept', 'dismiss', 'undo']), id }),
]);

const modelAvailable = () => Boolean(process.env.MEMORY_CONSOLIDATION_MODEL);
const available = store => Boolean(store.db || process.env.MEMORY_CONSOLIDATION_REGISTRY === '1');
const scheduled = store => Boolean(store.nightlyOrganizer || process.env.MEMORY_CONSOLIDATION_SCHEDULED === '1');
const match = (index, ref) => ref && sameRevision(index.get(ref.id), ref) && active(index.get(ref.id));
const current = (index, s) => (s.note || match(index, s.from)) && (!s.to || match(index, s.to));
const stamp = ref => ref && [ref.id, ref.version, ref.createdAt, ref.graphVersion];
const suggestionId = (profile, { action, from, to, note }) =>
  stableId([profile, action, stamp(from), stamp(to), note?.title, note?.body, note?.kind]);

// If another accepted relationship touched a shared endpoint, issue a
// fresh review ID for the resulting revision. Old tabs cannot approve it.
function refreshSuggestions(profile, config, plan) {
  for (const s of config.suggestions) {
    for (const field of ['from', 'to']) {
      const ref = s[field], row = ref && plan.index.get(ref.id);
      if (row && sameRevision(row, ref)) s[field] = plan.committed(row);
    }
    s.id = suggestionId(profile, s);
  }
}

async function settings(store, profile, input) {
  const db = records(store, profile);
  const { state, config } = await organizerState(db);
  const { enabled, model, retentionDays } = input;
  if (enabled && !available(store)) throw new FileError('The hosted organizer needs a workspace update.', 503);
  if (model && (!enabled || !modelAvailable())) throw new FileError('Enable a configured model first.');
  Object.assign(config, { enabled, model, retentionDays });
  const changes = expire(config);
  let extra;
  if (!store.db && available(store)) {
    const key = registryKey(store.userId, profile);
    extra = { hosted: [enabled
      ? { Put: { TableName: store.table, Item: { ...key, userId: store.userId, profileId: profile } } }
      : { Delete: { TableName: store.table, Key: key } }] };
  }
  await db.commit(state, [...changes, ['organizer', config]], undefined, undefined, extra);
}

async function rowsById(store, profile, refs) {
  const ids = [...new Set(refs.filter(Boolean).map(ref => ref.id))];
  const rows = store.graphRows && ids.length ? await store.graphRows(profile, ids)
    : ids.map(id => store.memory(profile, id, true));
  return new Map(rows.filter(Boolean).map(row => [row.id, row]));
}

async function overview(store, profile) {
  const db = records(store, profile);
  const { state, config } = await organizerState(db);
  const prior = config.suggestions.length;
  const expired = expire(config);
  const index = await rowsById(store, profile, [...config.recent, ...config.suggestions.flatMap(s => [s.from, s.to])]);
  if (expired.length || config.suggestions.length !== prior) await db.commit(state, [...expired, ['organizer', config]]);
  const recent = config.recent.filter(r => match(index, r) && index.get(r.id).status !== 'conflicting')
    .map(({ id }) => ({ id, title: index.get(id).title }));
  const visible = config.suggestions.filter(s => current(index, s));
  // Show expiring proposals first, preserving the order within each group.
  const suggestions = visible.sort((a, b) => Number(!!b.note) - Number(!!a.note)).map(s => {
    const { body, title, kind } = s.note ?? index.get(s.from.id);
    const target = s.to && index.get(s.to.id);
    return { id: s.id, action: s.action, body, title, kind, ...(target && { targetTitle: target.title, targetBody: target.body }) };
  });
  const { enabled, model, retentionDays, lastRun, previousRuns = [] } = config;
  return { available: available(store), enabled, model, modelAvailable: modelAvailable(), scheduled: scheduled(store),
    retentionDays, lastRun, previousRuns, recent, suggestions, pending: messageCount(config) };
}

async function readBatch(db, config) {
  const messages = [], changes = [], threads = new Map();
  let processed = 0, characters = 0;
  // Limit model context, graph writes, and the number of pages touched by
  // a single transaction. Leave overflow in the inbox for a subsequent run.
  while (config.queue.length && changes.length < 4 && processed < 12) {
    const page = config.queue[0], key = inboxKey(page.id);
    const items = (await db.read(key))?.messages;
    if (!items) throw stale();
    while (items.length && processed < 12) {
      const m = items[0];
      let text = m.text;
      if (m.thread) {
        if (!threads.has(m.thread)) threads.set(m.thread, await db.read('thread#' + m.thread));
        text = threads.get(m.thread)?.messages.find(row => row.id === m.id && row.role === 'user')?.text;
      }
      if (text && characters + text.length > 16000) break;
      items.shift();
      processed++;
      if (!safeText(text)) continue;
      characters += text.length;
      messages.push({ ...m, text, received: page.at });
    }
    if (items.length) {
      page.count = items.length;
      changes.push([key, { messages: items }]);
      break;
    }
    config.queue.shift();
    changes.push([key]);
  }
  return { messages, changes, processed };
}

async function blocked(db, profile, note) {
  const id = historyId(profile, note.body);
  const [receipt, forgotten] = await Promise.all([db.read('history-note#' + id), db.read(forgottenKey(profile, note.body))]);
  return Boolean(receipt || forgotten);
}

function remember(config, plan) {
  config.recent = [...new Set([...plan.added, ...config.recent.filter(r => match(plan.index, r)).map(r => r.id)])]
    .slice(0, 12).map(id => plan.committed(plan.index.get(id)));
}

async function processBatch(store, profile, db, config, state, extract) {
  const queue = structuredClone(config.queue);
  const batch = await readBatch(db, config);
  const rows = await store.organizerRows(profile);
  const plan = organizerWrites(store, profile, rows);
  const { index } = plan;
  const stats = { at: Date.now(), processed: batch.processed, added: 0, linked: 0, skipped: 0, duplicates: 0 };
  const existing = new Map(), subjects = new Map();
  function track(row) {
    const key = fingerprint(row.body);
    if (!existing.has(key)) existing.set(key, row);
    const pair = subjectOf(row.body);
    if (pair && active(row) && (!subjects.has(pair[0]) || subjects.get(pair[0]).row.updatedAt < row.updatedAt)) {
      subjects.set(pair[0], { row, value: pair[1] });
    }
  }
  // Prefer keeping explicitly saved notes when flagging historical duplicates.
  rows.sort((a, b) => Number(!!untouched(a)) - Number(!!untouched(b)) || b.updatedAt - a.updatedAt);
  rows.forEach(track);
  config.suggestions = config.suggestions.filter(s => current(index, s));
  const seen = new Set([...config.suggestions, ...(config.dismissed ?? [])].map(s => s.id));
  // A backlog of cleanup suggestions must not stall incoming captures.
  const unsaved = config.suggestions.filter(s => s.note);
  const pending = new Set(unsaved.map(s => fingerprint(s.note.body)));
  const counts = { unsaved: unsaved.length, historical: config.suggestions.length - unsaved.length };
  const suggestions = [];
  function suggest(action, from, to, note) {
    const id = suggestionId(profile, { action, from: from && plan.committed(from), to: to && plan.committed(to), note });
    if (seen.has(id)) return;
    const group = note ? 'unsaved' : 'historical';
    if (counts[group] >= 40) {
      if (note) throw new FileError('Review or dismiss pending suggestions to make room for new ones. This batch is still waiting.', 409);
      return;
    }
    counts[group]++;
    seen.add(id);
    if (note) pending.add(fingerprint(note.body));
    suggestions.push({ id, action, from, to, note });
  }
  async function checkedExtract(input, options) {
    // Recheck active profile, consent and source generation immediately
    // before crossing the model boundary, including after slow index reads.
    const [latest, profileActive] = await Promise.all([organizerState(db), store.db
      ? store.db.prepare('SELECT 1 FROM profiles WHERE id=? AND archived_at IS NULL').get(profile)
      : store.profile(store.userId, profile)]);
    if (!profileActive || !latest.config.enabled || !latest.config.model || latest.state.generation !== state.generation ||
        batch.messages.some(m => m.received + config.retentionDays * day <= Date.now())) throw stale();
    return extract(input, options);
  }
  const candidates = await proposals(batch.messages, rows, config.model ? async input => {
    try {
      return await checkedExtract(input);
    } catch (error) {
      if (!error.retryFactsOnly) throw error;
      return checkedExtract({ messages: input.messages, memories: [] }, { factsOnly: true });
    }
  } : null);
  // An unusually dense turn may contain more facts than fit in one DynamoDB
  // transaction. Retain its source and resume after already committed facts.
  let complete = true, checks = 0;
  for (const { note, review, relation, target } of candidates) {
    const key = fingerprint(note.body);
    if (existing.has(key) || pending.has(key) || await blocked(db, profile, note)) {
      stats.duplicates++;
      continue;
    }
    if (plan.added.size >= 12 || checks++ >= 24) { complete = false; break; }
    const pair = subjectOf(note.body), prior = pair && subjects.get(pair[0]);
    if (prior && prior.value !== pair[1]) {
      const replacement = note.at > prior.row.createdAt && /\b(?:now|instead of|switched|replaced|migrated|no longer)\b/iu.test(note.body);
      suggest(replacement ? 'supersedes' : 'contradicts', null, prior.row, note);
    } else if (target && relation) {
      // A model alone cannot discard a new claim as a duplicate.
      suggest(relation, null, target, note);
    } else if (review) {
      suggest('save', null, null, note);
    } else {
      track(plan.create(note));
      stats.added++;
    }
  }
  stats.skipped += Math.max(0, batch.processed - candidates.length);
  for (const row of rows) {
    if (!active(row) || !untouched(row) || row.links?.length || !safeText(row.body)) continue;
    const keeper = existing.get(fingerprint(row.body));
    if (!durableHistory(row.body) || (keeper.id !== row.id && active(keeper))) suggest('archive', row);
  }
  for (const [row, project] of projectPairs([...index.values()])) {
    // Only an explicit named project in newly captured evidence can create
    // a link automatically. Older notes and model inferences require review.
    if (plan.added.has(row.id) && await plan.link(row, project, 'part_of')) stats.linked++;
    else suggest('part_of', row, project);
  }
  refreshSuggestions(profile, config, plan);
  config.suggestions.push(...suggestions.map(({ action, from, to, note }) => ({
    id: suggestionId(profile, { action, from: from && plan.committed(from), to: to && plan.committed(to), note }),
    action, ...(note && { note }), ...(from && { from: plan.committed(from) }), ...(to && { to: plan.committed(to) }),
  })));
  if (!complete) {
    config.queue = queue;
    batch.changes = [];
  }
  remember(config, plan);
  if (config.lastRun) config.previousRuns = [config.lastRun, ...(config.previousRuns ?? [])].slice(0, 6);
  config.lastRun = stats;
  await db.commit(state, [...batch.changes, ['organizer', config]], undefined, undefined, plan.writes());
  return { ...stats, pending: messageCount(config) };
}

// An idle scheduled profile does not read memory bodies or invoke a model.
// Consent, the queue and the reviewed graph revisions must all still match
// when the transaction commits. Failed runs leave the source batch intact.
export async function runConsolidation(store, profile, { extract = extractWithBedrock, scheduled = false } = {}) {
  const db = records(store, profile);
  let { state, config } = await organizerState(db);
  if (!config.enabled) {
    if (scheduled) return { pending: 0 };
    throw unavailable();
  }
  const count = config.suggestions.length;
  const expired = expire(config);
  if (expired.length || count !== config.suggestions.length) {
    await db.commit(state, [...expired, ['organizer', config]]);
    ({ state, config } = await organizerState(db));
    if (!config.enabled) throw unavailable();
  }
  if (scheduled && !config.queue.length && config.lastRun) return { pending: 0 };
  return processBatch(store, profile, db, config, state, extract);
}

async function review(store, profile, input) {
  const db = records(store, profile);
  const { config, state } = await organizerState(db);
  const item = config.suggestions.find(s => s.id === input.id);
  const undo = input.action === 'undo';
  const from = undo ? config.recent.find(r => r.id === input.id) : item?.from;
  if (undo ? !from : !item || !config.enabled || item.note && item.note.received + config.retentionDays * day <= Date.now()) throw stale();
  const rows = await rowsById(store, profile, [from, item?.to]);
  const plan = organizerWrites(store, profile, [...rows.values()]);
  if (undo) {
    if (!match(rows, from)) throw stale();
    await plan.archive(rows.get(from.id));
  } else {
    config.suggestions = config.suggestions.filter(s => s.id !== input.id);
    if (input.action === 'dismiss') {
      config.dismissed = [...(config.dismissed ?? []), { id: item.id }].slice(-500);
    } else {
      if (!current(rows, item)) throw stale();
      if (item.note) {
        if (await blocked(db, profile, item.note) || item.note.thread && !await db.read('thread#' + item.note.thread)) throw stale();
      }
      const source = item.note ? plan.create(item.note) : rows.get(from.id);
      if (item.action === 'archive') await plan.archive(source);
      else if (item.to && item.action !== 'duplicate' && !await plan.link(source, rows.get(item.to.id), item.action)) throw stale();
    }
  }
  refreshSuggestions(profile, config, plan);
  config.recent = [...plan.added].map(id => plan.committed(plan.index.get(id)))
    .concat(config.recent.filter(r => !rows.has(r.id) || match(rows, r)).map(r => rows.has(r.id) ? plan.committed(rows.get(r.id)) : r)).slice(0, 12);
  await db.commit(state, [['organizer', config]], undefined, undefined, plan.writes());
}

export async function organizer(store, profile, input) {
  if (input !== undefined) {
    const result = request.safeParse(input);
    if (!result.success) throw new FileError('Check the organizer settings.');
    const action = result.data;
    if (action.action === 'settings') await settings(store, profile, action);
    else if (action.action === 'run') await runConsolidation(store, profile);
    else await review(store, profile, action);
  }
  return overview(store, profile);
}
