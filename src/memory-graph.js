import { membership, memberships, currentMembership, asEdge, belongs, projectPage } from './project-membership.js';
import { mailContent } from './mail-recall.js';
import { candidate, projectAliases } from './auto-save.js';
import { neighborIds, statusAfterRemoval } from './graph-storage.js';
import { projectPrompt, projectTopic } from './prompt-project.js';
import { isHistoricalQuery, rankMemories, recallEligible, searchTerms, summarizeMemory, words } from './workspace-records.js';

const symmetric = new Set(['contradicts', 'related_to']);
const derived = new Set(['conflicting', 'superseded']);
const samePair = (a, b) => (a.from === b.from && a.to === b.to) || (a.to === b.from && a.from === b.to);
const sameEdge = (a, b) => a.type === b.type && samePair(a, b) && (symmetric.has(a.type) || a.from === b.from);
const active = row => !['archived', 'superseded'].includes(row.status);

export async function rowsById(store, profile, ids, vectors) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = store.graphRows ? await store.graphRows(profile, unique, vectors)
    : await Promise.all(unique.map(id => store.memory(profile, id, true)));
  return new Map(rows.filter(Boolean).map(row => [row.id, row]));
}

function metadata(row, links, status) {
  return { id: row.id, version: row.version, createdAt: row.createdAt, graphVersion: row.graphVersion ?? 0, links, status };
}

function updateEndpoint(row, edge, adding) {
  let links = row.links ?? [];
  if (adding) {
    // Explicit replacement resolves a direct conflict between these two notes.
    if (edge.type === 'supersedes') links = links.filter(e => e.type !== 'contradicts' || !samePair(e, edge));
    links = [...links, edge];
  } else links = links.filter(e => !sameEdge(e, edge));
  let status = statusAfterRemoval(row, links);
  if (adding && edge.type === 'contradicts') status = 'conflicting';
  if (adding && edge.type === 'supersedes' && row.id === edge.to) status = 'superseded';
  return metadata(row, links, status);
}

const missing = { error: 'Choose two existing memories in this profile.', code: 404 };
const stale = { error: 'The memory or permission changed. Reopen the note and try again.', code: 409 };

// Graph changes share one conditional transaction with their backlinks. Neither
// version nor graphVersion comes from the caller. Both guard the read/modify/write.
export async function changeGraph(store, profile, id, input, auth, reviewed) {
  let changes;
  if (input.action === 'status') {
    const row = await store.memory(profile, id, true);
    if (!row) return missing;
    if (reviewed && !reviewed(row)) return stale;
    if (derived.has(row.status)) return { error: 'Remove the conflict or replacement link first.', code: 409 };
    if ((row.status ?? 'active') === input.status) return { ok: true, unchanged: true };
    changes = [metadata(row, row.links ?? [], input.status)];
  } else {
    const { action, ...edge } = input;
    const { from, to, type } = edge;
    if (from === to || (from !== id && to !== id)) return { error: 'Select a different memory to link to this one.', code: 400 };
    const rows = await rowsById(store, profile, [from, to]);
    const source = rows.get(from), target = rows.get(to);
    if (!source || !target) return missing;
    if (reviewed && !reviewed(source, target)) return stale;
    const adding = action === 'link';
    const exists = source.links?.some(e => sameEdge(e, edge)) ?? false;
    if (exists !== (target.links?.some(e => sameEdge(e, edge)) ?? false)) return stale;
    // Existing inline edges can still be removed. New project assignments
    // use an independent record, guarded by both endpoints and the grant.
    if (!exists && type === 'part_of' && (store.db || store.client || store.assign)) {
      const present = await currentMembership(store, profile, source, target);
      if (present === adding) return { ok: true, unchanged: true };
      const ref = membership(source, target);
      changes = [source, target].map(row => metadata(row, row.links ?? [], row.status ?? 'active'));
      return await store.updateGraph(profile, changes, auth, { ref, remove: !adding }) ? { ok: true } : stale;
    }
    if (exists === adding) return { ok: true, unchanged: true };
    // Only the current decision can replace or be replaced. This also
    // prevents circular replacements without an unbounded graph walk.
    if (adding && ['supersedes', 'contradicts'].includes(type) && (!active(source) || !active(target))) {
      return { error: 'Restore archived memories or remove their replacement before changing the current decision.', code: 409 };
    }
    changes = [source, target].map(row => updateEndpoint(row, edge, adding));
    if (changes.some(row => row.links.length > 24)) return { error: 'Each memory can have 24 links. Remove a link first.', code: 409 };
  }
  return await store.updateGraph(profile, changes, auth) ? { ok: true } : stale;
}

export async function importGraph(store, profile, { statuses, links }) {
  let applied = 0, skipped = 0;
  // Edges can share endpoints. Serialize this small batch so corrections and
  // replacement chains take effect in the order shown in the export.
  for (const edge of links) {
    const result = await changeGraph(store, profile, edge.from, { action: 'link', ...edge });
    if (result.ok && !result.unchanged) applied++;
    else skipped++;
  }
  for (const { id, status } of statuses) {
    const result = await changeGraph(store, profile, id, { action: 'status', status });
    if (result.ok && !result.unchanged) applied++;
    else skipped++;
  }
  return { applied, skipped };
}

function snippet(row) {
  const { id, title, kind, preview, status } = row.preview === undefined ? summarizeMemory(row) : row;
  return { id, title, kind, preview, status: status ?? 'active' };
}

const ignored = new Set(('this that with from uses using used have will they more should their before after about ' +
  'your what when where need must been into here only prefer note memory project team decision work profile workflow ' +
  'fact preference same saved update latest repository requires every').split(' '));
export function keywords(text) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu) ?? [])
    .filter(word => !ignored.has(word) && /\p{L}/u.test(word)));
}

// Suggestions are computed from current content on demand, kept separate
// from confirmed links and never used to change recall or a note's status.
async function suggestions(store, profile, row) {
  if (!active(row)) return [];
  const exclude = new Set([row.id, ...neighborIds(row)]);
  const mail = mailContent(row);
  const content = mail ?? row;
  const subject = mail ? null : candidate(row.body);
  const terms = keywords(content.title + ' ' + content.body);
  const title = keywords(content.title);
  const take = async (query, limit) => (await store.listMemories(profile, { query, limit, offset: 0 })).items;
  const [near, recent] = await Promise.all([
    // Confirmed links remain usable even if the vector index is unavailable.
    (store.suggestMemories ? store.suggestMemories(profile, row.id) : take(row.title, 20)).catch(() => []),
    take('', 32),
  ]);
  const matches = new Map(near.map(item => [item.id, item]));
  const proposals = [];
  const pool = new Map([...near, ...recent].map(item => [item.id, item]));
  const originals = mail && await rowsById(store, profile, [...pool.keys()]);
  for (const item of pool.values()) {
    if (exclude.has(item.id) || !active(item)) continue;
    const other = subject && candidate(item.preview);
    const conflict = other && other.subject === subject.subject && other.value !== subject.value;
    const message = mail && originals.has(item.id) && mailContent(originals.get(item.id));
    const text = message ? message.title + ' ' + message.body : item.title + ' ' + item.preview;
    const common = [...keywords(text)].filter(term => terms.has(term));
    if (mail && (!message || common.length < 2 || !common.some(k => k.length >= 5))) continue;
    const strong = common.filter(term => title.has(term) || term.length >= 5);
    if (!conflict && !strong.length && common.length < 2 && !matches.has(item.id)) continue;
    const score = (conflict ? 100 : 0) + strong.length * 2 + common.length + (matches.has(item.id) ? 2 : 0);
    const reason = conflict ? 'Different values for the same preference or fact'
      : common.length ? 'Shared terms · ' + common.slice(0, 3).join(', ').slice(0, 150) : 'Similar meaning';
    proposals.push({ score, suggestion: { type: conflict ? 'contradicts' : 'related_to', memory: snippet(item), reason } });
  }
  return proposals.sort((a, b) => b.score - a.score).slice(0, 5).map(item => item.suggestion);
}

export async function relatedMemories(store, profile, id) {
  const row = await store.memory(profile, id, true);
  if (!row) return null;
  await projectPage(store, profile, { items: [row] });
  const [neighbors, proposed] = await Promise.all([
    rowsById(store, profile, neighborIds(row)), suggestions(store, profile, row),
  ]);
  const links = [];
  await projectPage(store, profile, { items: [...neighbors.values()] });
  for (const edge of row.links ?? []) {
    const other = neighbors.get(edge.from === id ? edge.to : edge.from);
    if (other?.links?.some(e => sameEdge(e, edge))) links.push({ ...edge, memory: snippet(other) });
  }
  return { status: row.status ?? 'active', links: links.slice(0, 24), suggestions: proposed };
}

// A handoff always opens its original ID. Only offer a pointer if both ends
// of every replacement still agree in this profile. Bound reads on corrupt
// graphs and long chains, and never report an intermediate note as current.
export async function replacementFor(store, profile, id) {
  let row = (await rowsById(store, profile, [id])).get(id);
  const seen = new Set([id]);
  while (row?.status === 'superseded' && seen.size <= 8) {
    const edges = (row.links ?? []).filter(edge => edge.type === 'supersedes' && edge.to === row.id);
    if (edges.length !== 1 || seen.has(edges[0].from)) return;
    const [edge] = edges;
    seen.add(edge.from);
    row = (await rowsById(store, profile, [edge.from])).get(edge.from);
    if (!row?.links?.some(other => sameEdge(edge, other))) return;
    if (active(row)) return { id: row.id, status: row.status ?? 'active' };
  }
}

const projectEligible = row => ['active', 'pinned'].includes(row.status ?? 'active');

// Legacy direct links must still agree at both ends. Indexed membership
// references have no note content and must match both current lifetimes.
export async function projectMembers(store, profile, projectId, { ids, vectors, added } = {}) {
  const anchor = (await rowsById(store, profile, [projectId], vectors)).get(projectId);
  if (!anchor || !projectEligible(anchor)) return new Map();
  const edges = (anchor.links ?? []).filter(edge => edge.type === 'part_of' && edge.to === projectId
    && (!ids || ids.includes(edge.from)));
  const refs = await memberships(store, profile, projectId, { ids });
  const rows = await rowsById(store, profile, [...edges, ...refs].map(edge => edge.from), vectors);
  const members = new Map([[projectId, anchor]]);
  for (const edge of edges) {
    const member = rows.get(edge.from);
    if (member?.links?.some(other => sameEdge(other, edge))) members.set(member.id, member);
  }
  for (const ref of refs) {
    const row = rows.get(ref.from);
    if (!belongs(ref, row, anchor) || members.has(row.id)) continue;
    added?.set(row.id, ref.at);
    const edge = asEdge(ref);
    (anchor.links ??= []).push(edge);
    (row.links ??= []).push(edge);
    members.set(row.id, row);
  }
  return members;
}

// Vectors stay in a request-local side map. Only confirmed members are scored.
// Exact IDs and generic labels should never acquire semantic neighbors.
async function rankProject(store, rows, query, vectors) {
  let vector;
  if (vectors?.size && rows.length && !labelledLookup.test(query) &&
      !/\b(?=[\w.-]*\d)(?=[\w.-]*[a-z])[\w.-]{4,}\b/iu.test(query) &&
      !/^(?:decision|next step)$/iu.test(query)) {
    try {
      vector = await store.embed(query);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      // Local search and provider failures use the same lexical ranking.
    }
  }
  return rankMemories(rows, searchTerms(query), query, row => {
    const saved = vectors?.get(row.id);
    return vector?.length && saved?.length === vector.length
      ? saved.reduce((sum, n, i) => sum + n * vector[i], 0) : 0;
  });
}

// A label followed by one distinctive name can be a useful lead when the
// label is missing. Never treat a project name or arbitrary subject as noise.
// Only explicit searches can offer leads, never automatic prompt context.
const labelledLookup = /^(notes?|reference|tickets?|issues?|roadmap|agenda|plans?|tracking)\s+(#\d{3,}|[\p{L}\p{N}][\p{L}\p{N}._-]{3,})$/u;
export async function searchNotes(store, profile, { query, limit, projectId }) {
  const vectors = new Map();
  const scope = projectId ? await projectMembers(store, profile, projectId, { vectors }) : null;
  const ranked = text => rankMemories([...scope.values()], searchTerms(text), text);
  const results = scope
    ? (await rankProject(store, [...scope.values()], query, vectors)).slice(0, limit).map(({ lastEditor, autoReceipt, ...row }) => summarizeMemory(row))
    : (await store.listMemories(profile, { query, limit, offset: 0 })).items;
  const hint = !results.length && labelledLookup.exec(query);
  if (!hint) return { results };
  const [, unmatched, name] = hint;
  const candidates = scope ? ranked(name) : (await store.listMemories(profile,
    { query: name, offset: 0, limit: 2, embedQuery: () => null })).items;
  if (candidates.length !== 1) return { results };
  const id = candidates[0].id;
  const row = (scope ?? await rowsById(store, profile, [id])).get(id);
  if (!row || !projectEligible(row) || (!scope && row.links?.some(edge => edge.type === 'part_of'))) return { results };
  if (!scope && (await memberships(store, profile, id, { parents: true })).some(ref => ref.from === id && ref.memberCreated === row.createdAt)) return { results };
  // A prefix or semantic neighbor is insufficient for a partial match.
  const phrase = ' ' + words(name).join(' ') + ' ';
  if (![row.title, row.body].some(text => (' ' + words(text).join(' ') + ' ').includes(phrase))) return { results };
  return { results, suggestion: { id, unmatched } };
}

const titleKey = title => title.normalize('NFC').trim().replace(/ +/gu, ' ').toLowerCase();

// A name is a lookup hint, never permission to widen an assigned project.
// Search both exact title forms so a common project name isn't displaced by
// many newer decision notes. Skip semantic expansion for these title probes.
export function projectLookup(projectName) {
  const name = titleKey(projectName);
  const bare = row => titleKey(row.title) === name;
  const matches = row => bare(row) || titleKey(row.title).replace(/^project(?: ?[:·] ?| )/u, '') === name
    || projectAliases(row).some(alias => titleKey(alias) === name);
  const probes = ['Project · ' + projectName, projectName];
  const search = (store, profile) => probes.map(query =>
    store.listMemories(profile, { query, offset: 0, limit: 20, includeLinks: true, embedQuery: () => null }));
  // Undefined means no match. Null means ambiguous or truncated, which
  // cannot authorize a new project or an update to an existing one.
  function resolve(pages) {
    // Ranking puts exact title tokens first. If the page ends inside that
    // group, another eligible anchor could be hidden beyond our read limit.
    if (pages.some(({ items, nextOffset }, i) => nextOffset &&
      words(items.at(-1).title).join(' ') === words(probes[i]).join(' '))) return null;
    const candidates = pages.flatMap(page => page.items).filter(row => projectEligible(row) && matches(row) &&
      (!bare(row) || row.links?.some(edge => edge.type === 'part_of' && edge.to === row.id)));
    const ids = new Set(candidates.map(row => row.id));
    if (ids.size > 1) return null;
    return ids.values().next().value;
  }
  return { bare, matches, search, resolve };
}

const byNewest = (a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id);
const checkpoint = row => /^(next step|decision) · /u.exec(titleKey(row.title))?.[1];

function resumeNotes(anchor, members, ranked, limit, automatic) {
  const recent = ['next step', 'decision'].map(label => members.find(row => checkpoint(row) === label)).filter(Boolean);
  const results = [...new Set([anchor, ...ranked, ...recent, ...(automatic ? [] : members)])].slice(0, limit);
  const links = results.slice(1).map(row => ({ type: 'part_of', from: row.id, to: anchor.id }));
  return { projectId: anchor.id, results, links };
}

async function resumeProject(store, profile, { projectName, projectId, query, limit = 3 }) {
  const empty = { results: [], links: [] };
  const lookup = projectLookup(projectName);
  const id = projectId ?? await namedProject(store, profile, projectName);
  if (!id) return empty;
  const vectors = query ? new Map() : null;
  const scope = await projectMembers(store, profile, id, { vectors });
  const anchor = scope.get(id);
  if (!anchor || !lookup.matches(anchor)) return empty;
  const members = [...scope.values()].filter(row => row !== anchor && projectEligible(row)).sort(byNewest);
  if (!projectId && lookup.bare(anchor) && !members.length) return empty;
  return resumeNotes(anchor, members, query ? await rankProject(store, members, query, vectors) : [], limit, false);
}

// Rank inside an explicit project before applying the result limit. The
// same membership boundary applies to every subsequent graph lookup.
async function recall(store, profile, { query = '', limit, projectId, ids, forPrompt }, { graph, full, verified, vectors = new Map() }) {
  const historical = isHistoricalQuery(query);
  const visible = row => row && recallEligible(row, historical);
  const scope = verified ?? (projectId ? await projectMembers(store, profile, projectId, { ids, vectors: ids ? null : vectors }) : null);
  const items = ids ? ids.map(id => scope?.get(id)).filter(visible).slice(0, limit)
    : scope ? (await rankProject(store, [...scope.values()], query, vectors)).slice(0, limit)
    : (await store.listMemories(profile, { query, offset: 0, limit })).items;
  // Reserve room for confirmed one-hop evidence. A neighbor never becomes
  // a second starting point. Fetch all full direct matches in one batch.
  const count = graph && !ids ? Math.min(5, Math.ceil(limit / 2)) : limit;
  const direct = scope ?? await rowsById(store, profile, items.slice(0, full ? limit : count).map(row => row.id));
  if (!scope && graph && !forPrompt && limit > 1) await projectPage(store, profile, { items: [...direct.values()] });
  const roots = items.slice(0, count).map(item => direct.get(item.id)).filter(visible);
  if (!graph || limit === 1) return { results: roots, links: [] };
  // Automatic context follows explanations and prerequisites of a match,
  // never every related note or every project that shares a prerequisite.
  const matches = forPrompt && new Set(items.map(row => row.id));
  const edges = roots.flatMap(row => (row.links ?? []).filter(edge =>
    !forPrompt || edge.type === 'contradicts' ||
    (edge.from === row.id && ['decided_because', 'depends_on'].includes(edge.type)) ||
    (matches.has(edge.from) && matches.has(edge.to))));
  const neighbors = scope ?? await rowsById(store, profile, edges.flatMap(e => [e.from, e.to]).filter(id => !direct.has(id)));
  if (!scope && !forPrompt) await projectPage(store, profile, { items: [...neighbors.values()] });
  const selected = new Map();
  const links = [];
  const add = row => {
    if (visible(row) && selected.size < limit && !selected.has(row.id)) selected.set(row.id, row);
  };
  for (const root of roots) add(root);
  edges.sort((a, b) => {
    const priority = type => ['contradicts', 'supersedes', 'decided_because', 'depends_on', 'part_of', 'related_to'].indexOf(type);
    return priority(a.type) - priority(b.type);
  });
  for (const edge of edges) {
    if (ids && (!selected.has(edge.from) || !selected.has(edge.to))) continue;
    const from = direct.get(edge.from) ?? neighbors.get(edge.from);
    const to = direct.get(edge.to) ?? neighbors.get(edge.to);
    if (!visible(from) || !visible(to) || ![from, to].every(row => row.links?.some(e => sameEdge(e, edge)))) continue;
    add(from);
    add(to);
    if (selected.has(from.id) && selected.has(to.id) && links.length < 48 && !links.some(e => sameEdge(e, edge))) links.push(edge);
  }
  for (const item of items.slice(count)) add(full ? direct.get(item.id) : item);
  return { results: [...selected.values()], links };
}

export async function projectContext(store, profile, input) {
  const { results, links } = await recall(store, profile, input, { graph: true, full: false });
  return { results: results.map(snippet), links };
}

const clarify = () => ({ results: [], links: [], clarifyProject: true });
const anchorName = row => row.title.replace(/^project(?: ?[:·] ?| )/iu, '').trim();

export async function namedProject(store, profile, name) {
  const lookup = projectLookup(name);
  const pages = await Promise.all(lookup.search(store, profile));
  const bare = pages.flatMap(page => page.items).filter(lookup.bare);
  if (bare.length) await projectPage(store, profile, { items: bare });
  return lookup.resolve(pages);
}

async function scopedPrompt(store, profile, input, projectId, expectedName) {
  if (!projectId) return clarify();
  const vectors = new Map();
  const scope = await projectMembers(store, profile, projectId, { vectors });
  const anchor = scope.get(projectId);
  if (!anchor || (expectedName && !projectLookup(expectedName).matches(anchor))) return clarify();
  // A general project description is context, not evidence for a fact.
  // Let it match a direct question only on its text.
  vectors.delete(anchor.id);
  const name = anchorName(anchor);
  if (!name || (name === anchor.title && scope.size === 1)) return clarify();
  const query = projectTopic(input.query, expectedName ?? name);
  const members = [...scope.values()].filter(row => row !== anchor && projectEligible(row)).sort(byNewest);
  if (!query) return { ...resumeNotes(anchor, members, [], input.limit, true), resolvedProject: name };
  // A direct question must match its subject. A handoff's fallback notes can
  // otherwise turn a missing or archived fact into an unrelated answer.
  // Only collapse broad checkpoint questions. Earlier decisions on a
  // different subject must remain searchable by that subject.
  const topic = searchTerms(query).join(' ');
  if (!isHistoricalQuery(query) && (topic === 'decision' || topic === 'next step')) {
    vectors.clear();
    const matches = members.filter(row => checkpoint(row) === topic);
    for (const row of matches.slice(1)) scope.delete(row.id);
  }
  const context = await recall(store, profile, { ...input, query, projectId },
    { graph: true, full: true, verified: scope, vectors });
  return { projectId, resolvedProject: name, ...context };
}

async function promptContext(store, profile, input) {
  const { query, session: { recent, first, active } } = input;
  const { names, reference, follows, returning, explicit } = projectPrompt(query);
  const read = (id, name) => scopedPrompt(store, profile, input, id, name);
  if (reference === 'first') return read(first);
  if (reference === 'previous') return read(recent[active ? 1 : 0]);
  // Bound the number of indexed probes regardless of prompt length.
  const resolved = names.length > 2 ? [] : await Promise.all(names.map(name => namedProject(store, profile, name)));
  if (reference === 'before') {
    const position = recent.indexOf(resolved[0]);
    return position < 0 ? clarify() : read(recent[position + 1]);
  }
  if (resolved.includes(null) || resolved.filter(Boolean).length > 1) return clarify();
  const index = resolved.findIndex(Boolean);
  if (index !== -1) return read(resolved[index], names[index]);
  if (!names.length && (returning || (follows && active))) return read(recent[0]);
  if (explicit && names.length) return clarify();

  const result = await recall(store, profile, input, { graph: true, full: true });
  // Never pick a project by recency alone. A lowercase name can be found via
  // a matching member, but still needs exact, unique, reciprocal membership.
  await projectPage(store, profile, { items: result.results }, { parentsOnly: true });
  const parents = new Set();
  for (const row of result.results) {
    for (const edge of row.links ?? []) {
      if (edge.type === 'part_of' && edge.from === row.id) parents.add(edge.to);
    }
  }
  if (!parents.size) return result;
  const anchors = await rowsById(store, profile, [...parents]);
  const text = ' ' + words(query).join(' ') + ' ';
  const mentioned = [...anchors.values()].filter(row => text.includes(' ' + words(anchorName(row)).join(' ') + ' '));
  if (mentioned.length === 1) {
    const name = anchorName(mentioned[0]);
    if (await namedProject(store, profile, name) === mentioned[0].id) return read(mentioned[0].id, name);
  }
  if (!mentioned.length && !names.length && active) return read(recent[0]);
  return clarify();
}

export async function getContext(store, profile, input) {
  const { project, projectId, projectName } = input;
  const { results, ...context } = input.session && !projectName && !projectId && input.forPrompt
    ? await promptContext(store, profile, input)
    : projectName ? await resumeProject(store, profile, input)
    : { ...(projectId && { projectId }), ...await recall(store, profile, input, { graph: project || !!projectId, full: true }) };
  const notes = results.map(({ id, title, kind, body, status = 'active', version }) => ({ id, title, kind, body, status, version }));
  return { ...context, results: notes };
}
