import { z } from 'zod';
import { id } from './contracts.js';
import { captureModel, extractWithBedrock } from './consolidation-model.js';
import { records, FileError } from './file-storage.js';
import { contentKey, stableId } from './workspace-records.js';
import { sameRevision } from './trash.js';
import { day, expire, inboxKey, messageCount, organizerState, registryKey, unavailable } from './organizer-inbox.js';
import { active, corroborates, fingerprint, forgottenKeys, historyId, normalize, projectPairs, proposals, safeText, subjectOf, untouched } from './organizer-rules.js';
import { organizerWrites, stale } from './organizer-writes.js';
import { durableHistory } from '../public/history-read.js';
import { historyRequest, currentArchive, forgottenClaims, revisitHistory } from './organizer-history.js';
import { overviewLinkId, profileOverview } from './profile-overview.js';
import { reflectProfile, validSuggestions } from './profile-reflection.js';

const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings'), enabled: z.boolean(), model: z.boolean(),
    modelOnly: z.literal(true).optional(),
    reflect: z.boolean().default(false), autoPromote: z.boolean().default(false),
    retentionDays: z.union([z.literal(1), z.literal(7), z.literal(30)]) }),
  z.strictObject({ action: z.enum(['run', 'reflect']) }),
  z.strictObject({ action: z.enum(['accept', 'dismiss', 'undo', 'confirmLink', 'dismissLink']), id }),
  historyRequest,
]);

const inboxModel = config => config.modelOnly ? captureModel() : process.env.MEMORY_CONSOLIDATION_MODEL;
const profileModel = () => process.env.MEMORY_PROFILE_MODEL || process.env.MEMORY_CONSOLIDATION_MODEL;
// Only expose public model names. Operators can configure a private identifier.
export const modelName = id => id === 'us.amazon.ergo-1.0' ? 'Amazon Ergo 1.0'
  : id === 'amazon.nova-lite-v1:0' ? 'Amazon Nova Lite' : 'Amazon Bedrock';
export const organizerAvailable = store => Boolean(store.db || process.env.MEMORY_CONSOLIDATION_REGISTRY === '1');
export const organizerScheduled = store => Boolean(store.nightlyOrganizer || process.env.MEMORY_CONSOLIDATION_SCHEDULED === '1');

export function registryChange(store, profile, enabled) {
  const key = registryKey(store.userId, profile);
  return enabled
    ? { Put: { TableName: store.table, Item: { ...key, userId: store.userId, profileId: profile } } }
    : { Delete: { TableName: store.table, Key: key } };
}
const match = (index, ref) => ref && sameRevision(index.get(ref.id), ref) && active(index.get(ref.id));
const suggestionLimit = 40;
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
  const { enabled, model, retentionDays, reflect, autoPromote } = input;
  if (input.modelOnly) config.modelOnly = true;
  if (enabled && !organizerAvailable(store)) throw new FileError('The hosted organizer needs a workspace update.', 503);
  if (model && (!enabled || !inboxModel(config))) throw new FileError('Enable a configured model first.');
  if (config.modelOnly && enabled && !model) throw new FileError('Automatic history capture requires model extraction.');
  if (reflect && (!enabled || !profileModel())) throw new FileError('Enable an organizer with a configured profile model first.');
  if (autoPromote && !model) throw new FileError('Enable inbox extraction with Amazon Bedrock to save corroborated facts.');
  if (enabled && !config.enabled) config.enabledAt = Date.now();
  if (!enabled) delete config.modelIssue;
  Object.assign(config, { enabled, model, retentionDays, reflect, autoPromote });
  if (!reflect) {
    delete config.reflections;
    delete config.reflectionProgress;
    delete config.lastReflection;
  }
  const changes = expire(config);
  let extra;
  if (!store.db && organizerAvailable(store)) extra = { hosted: [registryChange(store, profile, enabled)] };
  await db.commit(state, [...changes, ['organizer', config]], undefined, undefined, extra);
}

async function rowsById(store, profile, refs) {
  const ids = [...new Set(refs.filter(Boolean).map(ref => ref.id))];
  const rows = store.graphRows && ids.length ? await store.graphRows(profile, ids)
    : ids.map(id => store.memory(profile, id, true));
  return new Map(rows.filter(Boolean).map(row => [row.id, row]));
}

export async function readOverview(store, profile) {
  const db = records(store, profile);
  const { config } = await organizerState(db);
  if (!config.enabled) return { enabled: false };
  expire(config);
  await validSuggestions(store, profile, db, config);
  return profileOverview(profile, await store.organizerRows(profile), config);
}

async function overview(store, profile) {
  const db = records(store, profile);
  const { state, config } = await organizerState(db);
  const prior = config.suggestions.length;
  const expired = expire(config);
  await validSuggestions(store, profile, db, config);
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
  // New approvals use the same regional model for every account. Preserve
  // legacy settings on profiles that have already enabled the Organizer.
  const modelOnly = !enabled || !!config.modelOnly;
  const modelId = modelOnly ? captureModel() : inboxModel(config);
  return { available: organizerAvailable(store), enabled, model, modelAvailable: !!modelId, scheduled: organizerScheduled(store),
    modelName: modelName(modelId), modelOnly, ...(config.modelIssue && config.queue.length && { modelIssue: true }),
    profileModelAvailable: !!profileModel(), profileModelName: modelName(profileModel()),
    profileModelUS: profileModel() === 'us.amazon.ergo-1.0',
    reflect: !!config.reflect, autoPromote: !!config.autoPromote, lastReflection: config.lastReflection ?? null,
    retentionDays, lastRun, previousRuns, recent, suggestions, pending: messageCount(config) };
}

async function readBatch(store, profile, db, config) {
  const messages = [], changes = [], threads = new Map();
  const forgotten = config.queue.length ? await forgottenClaims(store, profile) : null;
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
      if (m.archive && !await currentArchive(db, m.archive)) text = undefined;
      if (text && characters + text.length > 16000) break;
      items.shift();
      processed++;
      if (!safeText(text) || forgotten(text)) continue;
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
  const keys = ['history-note#' + id, ...forgottenKeys(profile, note.body)];
  return (await Promise.all(keys.map(key => db.read(key)))).some(Boolean);
}

function remember(config, plan) {
  config.recent = [...new Set([...plan.added, ...config.recent.filter(r => match(plan.index, r)).map(r => r.id)])]
    .slice(0, 12).map(id => plan.committed(plan.index.get(id)));
}

// Rows are ordered with owner-authored and corrected memories first. A
// duplicate must match the whole note, and its keeper must survive commit.
async function tidy(profile, rows, config, plan, now) {
  const kept = new Map(), dismissed = new Set(config.dismissed?.map(s => s.id));
  const cutoff = now - Math.max(config.retentionDays, 7) * day;
  let archived = 0;
  for (const row of rows) {
    if (row.status && !['active', 'pinned'].includes(row.status)) continue;
    const key = contentKey(row);
    const keeper = kept.get(key);
    if (!row.status || row.status === 'active') {
      const temporary = row.updatedAt < cutoff && /^(?:today only|for today only|for this session only|just for tonight)[,:] [^.!?\n]+[.!]?$/iu.test(row.body);
      if ((keeper || temporary) && untouched(row) && !row.links?.length && safeText(row.body) &&
          !dismissed.has(suggestionId(profile, { action: 'archive', from: plan.committed(row) }))) {
        await plan.archive(row, keeper);
        if (++archived === 4) break;
        continue;
      }
    }
    if (!keeper) kept.set(key, row);
  }
  config.lastCleanup = now;
  return archived;
}

async function processBatch(store, profile, db, config, state, extract, scheduled) {
  const queue = structuredClone(config.queue);
  const batch = await readBatch(store, profile, db, config);
  const rows = await store.organizerRows(profile);
  await validSuggestions(store, profile, db, config);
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
  const archived = await tidy(profile, rows, config, plan, stats.at);
  if (archived) stats.archived = archived;
  rows.forEach(track);
  config.suggestions = config.suggestions.filter(s => current(index, s));
  const seen = new Set([...config.suggestions, ...(config.dismissed ?? [])].map(s => s.id));
  // Optional suggestions have separate limits for unsaved evidence and
  // changes to existing memories. Neither can block the next capture.
  const unsaved = config.suggestions.filter(s => s.note);
  const pending = new Map(unsaved.map(s => [fingerprint(s.note.body), s]));
  let historical = config.suggestions.length - unsaved.length;
  const suggestions = [];
  const optionalLinks = new Map();
  function suggest(action, from, to, note) {
    const id = suggestionId(profile, { action, from: from && plan.committed(from), to: to && plan.committed(to), note });
    if (seen.has(id)) return;
    if (from && to && config.dismissedLinks?.includes(overviewLinkId(profile, action, from, to))) return;
    if (!note && historical >= suggestionLimit) return;
    seen.add(id);
    const item = { id, action, from, to, note };
    if (note) pending.set(fingerprint(note.body), item);
    else historical++;
    suggestions.push(item);
  }
  function removeProposal(item) {
    const created = suggestions.indexOf(item);
    if (created >= 0) suggestions.splice(created, 1);
    else config.suggestions = config.suggestions.filter(s => s !== item);
    pending.delete(fingerprint(item.note.body));
  }
  async function checkedExtract(input, options) {
    // Recheck active profile, consent and source generation immediately
    // before crossing the model boundary, including after slow index reads.
    const forgotten = await forgottenClaims(store, profile);
    if (input.messages.some(m => forgotten(m.text))) throw stale();
    if (input.memories.some(m => forgotten(m.body))) {
      input = { messages: input.messages, memories: [] };
      options = { factsOnly: true };
    }
    const [latest, profileActive] = await Promise.all([organizerState(db), store.db
      ? store.db.prepare('SELECT 1 FROM profiles WHERE id=? AND archived_at IS NULL').get(profile)
      : store.profile(store.userId, profile)]);
    if (!profileActive || !latest.config.enabled || !latest.config.model || latest.state.generation !== state.generation ||
        batch.messages.some(m => m.received + config.retentionDays * day <= Date.now())) throw stale();
    return extract(input, config.modelOnly ? { ...options, modelOnly: true, modelId: inboxModel(config) } : options);
  }
  const candidates = await proposals(batch.messages, rows, config.model ? async input => {
    try {
      return await checkedExtract(input);
    } catch (error) {
      if (!error.retryFactsOnly) throw error;
      return checkedExtract({ messages: input.messages, memories: [] }, { factsOnly: true });
    }
  } : null, config.modelOnly);
  const repeated = new Map();
  const continuations = new Set();
  const disputed = new Set();
  if (config.autoPromote && config.model && batch.messages.some(m => m.thread)) {
    // The importer may split one long conversation across several stored
    // threads. Only the original part can count as independent evidence.
    for (const receipt of await db.list('history-thread#')) if (receipt.part > 1) continuations.add(receipt.id);
    for (const s of unsaved) {
      if (s.action === 'save' && s.note.thread && !continuations.has(s.note.thread)) repeated.set(fingerprint(s.note.body), s);
    }
    const values = new Map();
    for (const { note } of [...unsaved, ...candidates]) {
      const pair = subjectOf(note.body);
      if (!pair) continue;
      if (values.has(pair[0]) && values.get(pair[0]) !== pair[1]) disputed.add(pair[0]);
      values.set(pair[0], pair[1]);
    }
  }
  // An unusually dense turn may contain more facts than fit in one DynamoDB
  // transaction. Retain its source and resume after already committed facts.
  let complete = true;
  for (const { note, review, relation, target } of candidates) {
    const key = fingerprint(note.body);
    const pair = subjectOf(note.body), prior = pair && subjects.get(pair[0]);
    const priorSuggestion = repeated.get(key);
    const promote = !relation && !target && priorSuggestion && !continuations.has(note.thread) &&
      !disputed.has(pair?.[0]) && corroborates(priorSuggestion.note, note);
    const earlier = pending.get(key);
    // A fresh, independently eligible statement can replace an uncertain
    // proposal for the same words. Never promote a correction or an archive.
    const conflict = prior && prior.value !== pair[1];
    const clear = config.modelOnly && review === false && !conflict;
    const resolved = clear && earlier && ['save', 'related_to', 'part_of'].includes(earlier.action) && !earlier.note.archive &&
      normalize(earlier.note.body) === normalize(note.body);
    if (existing.has(key) || earlier && !promote && !resolved) {
      stats.duplicates++;
      continue;
    }
    let proposal;
    if (conflict) {
      const replacement = note.at > prior.row.createdAt && /\b(?:now|instead of|switched|replaced|migrated|no longer)\b/iu.test(note.body);
      proposal = replacement ? 'supersedes' : 'contradicts';
    } else if (target && relation && !clear) {
      // A model alone cannot discard a new claim as a duplicate.
      proposal = relation;
    } else if (review && !promote) proposal = 'save';
    // A dense rules-only turn can contain more conflicts than the entire
    // suggestion list. Only a write limit may cause a replay of the batch.
    if (proposal && suggestions.length >= suggestionLimit) continue;
    if (await blocked(db, profile, note)) {
      stats.duplicates++;
      continue;
    }
    if (proposal) {
      const before = suggestions.length;
      suggest(proposal, null, conflict ? prior.row : target, note);
      if (proposal === 'save' && config.autoPromote && config.model && note.thread &&
          !continuations.has(note.thread) && suggestions.length > before) repeated.set(key, suggestions.at(-1));
      continue;
    }
    if (plan.added.size >= 12) { complete = false; break; }
    if (promote && !resolved) {
      const thread = await db.read('thread#' + priorSuggestion.note.thread);
      const original = thread?.messages.find(m => m.role === 'user' && m.id === priorSuggestion.note.messageId);
      if (!original || !original.text.split(/(?<=[.!?])\s+|[\r\n]+/u).some(s => s.trim() === priorSuggestion.note.body)) continue;
      removeProposal(priorSuggestion);
      repeated.delete(key);
      track(plan.create(note));
      stats.added++;
      stats.promoted = (stats.promoted ?? 0) + 1;
    } else {
      if (resolved) removeProposal(earlier);
      const row = plan.create(note);
      track(row);
      if (target && relation) optionalLinks.set(row, { relation, target });
      stats.added++;
    }
  }
  stats.skipped = batch.processed - new Set(candidates.map(item => item.message)).size;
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
    optionalLinks.delete(row);
  }
  // Only the explicit named-project check above can authorize a link.
  for (const [row, { relation, target }] of optionalLinks) suggest(relation, row, target);
  refreshSuggestions(profile, config, plan);
  const proposed = suggestions.filter(s => s.note).length;
  if (proposed) stats.proposed = proposed;
  config.suggestions.push(...suggestions.map(({ action, from, to, note }) => ({
    id: suggestionId(profile, { action, from: from && plan.committed(from), to: to && plan.committed(to), note }),
    action, ...(note && { note }), ...(from && { from: plan.committed(from) }), ...(to && { to: plan.committed(to) }),
  })));
  // Rotate only temporary, unsaved proposals. Existing notes, history and
  // the separate cleanup list are unaffected, even with no dashboard visits.
  const overflow = config.suggestions.filter(s => s.note).slice(0, -suggestionLimit);
  if (overflow.length) {
    stats.rotated = overflow.length;
    config.suggestions = config.suggestions.filter(s => !overflow.includes(s));
  }
  if (!complete) {
    config.queue = queue;
    batch.changes = [];
  }
  remember(config, plan);
  // Empty nightly checks should not displace real activity in the dashboard.
  if (!scheduled || !config.lastRun || stats.processed || archived) {
    if (config.lastRun) config.previousRuns = [config.lastRun, ...(config.previousRuns ?? [])].slice(0, 6);
    config.lastRun = stats;
  }
  delete config.modelIssue;
  await db.commit(state, [...batch.changes, ['organizer', config]], undefined, undefined, plan.writes());
  return { ...stats, pending: messageCount(config) };
}

// Idle profiles only need a daily pass for time-limited captures.
// Consent, the queue and the reviewed graph revisions must all still match
// when the transaction commits. Failed runs leave the source batch intact.
export async function runConsolidation(store, profile, { extract = extractWithBedrock, scheduled = false, organize, finalBatch = false } = {}) {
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
  const result = scheduled && !config.queue.length && config.lastCleanup > Date.now() - day ? { pending: 0 }
    : await processBatch(store, profile, db, config, state, extract, scheduled);
  // Run once after the sweep. Keep the interactive inbox request and
  // manual overview action separate to respect the hosted request timeout.
  if (scheduled && config.reflect && (!result.pending || finalBatch)) {
    await reflectProfile(store, profile, { scheduled, organize });
  }
  return result;
}

async function reviewLink(store, profile, input) {
  const db = records(store, profile);
  const { config, state } = await organizerState(db);
  if (!config.enabled) throw unavailable();
  const expired = expire(config);
  await validSuggestions(store, profile, db, config);
  const rows = await store.organizerRows(profile);
  const edge = profileOverview(profile, rows, config).edges.find(e => e.id === input.id && !e.confirmed);
  if (!edge) throw stale();
  const plan = organizerWrites(store, profile, rows);
  const corresponds = s => s.action === edge.type && s.from?.id === edge.from && s.to?.id === edge.to;
  const matching = config.suggestions.filter(corresponds);
  config.suggestions = config.suggestions.filter(s => !corresponds(s));
  if (input.action === 'dismissLink') {
    config.dismissed = [...config.dismissed ?? [], ...matching.map(({ id }) => ({ id }))].slice(-500);
    config.dismissedLinks = [...config.dismissedLinks ?? [], edge.id].slice(-500);
  } else {
    if (!await plan.link(plan.index.get(edge.from), plan.index.get(edge.to), edge.type)) throw stale();
    refreshSuggestions(profile, config, plan);
  }
  await db.commit(state, [...expired, ['organizer', config]], undefined, undefined, plan.writes());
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
      if (item.from && item.to) {
        const link = overviewLinkId(profile, item.action, item.from, item.to);
        config.dismissedLinks = [...config.dismissedLinks ?? [], link].slice(-500);
      }
    } else {
      if (!current(rows, item)) throw stale();
      if (item.note) {
        if (item.note.archive && !await currentArchive(db, item.note.archive)) throw stale();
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
    else if (action.action === 'history') return revisitHistory(store, profile, action);
    else if (action.action === 'reflect') await reflectProfile(store, profile);
    else if (['confirmLink', 'dismissLink'].includes(action.action)) await reviewLink(store, profile, action);
    else await review(store, profile, action);
  }
  return overview(store, profile);
}
