import { historyTitle } from '../public/history-read.js';
import { FileError, records } from './file-storage.js';
import { organizeWithBedrock } from './profile-model.js';
import { evidenceFor } from './profile-overview.js';
import { expire, organizerState } from './organizer-inbox.js';
import { currentArchive, forgottenClaims } from './organizer-history.js';
import { stale } from './organizer-writes.js';
import { stableId } from './workspace-records.js';

// The same source check applies to review, preview and the model boundary.
export async function validSuggestions(store, profile, db, config, forgotten) {
  if (!config.suggestions.some(s => s.note)) return;
  forgotten ??= await forgottenClaims(store, profile);
  const checked = new Map();
  const current = await Promise.all(config.suggestions.map(s => {
    if (s.note && forgotten(s.note.body)) return false;
    // Removing a saved conversation also removes its suggestions in the
    // same transaction. File revisions and expiry need a separate check.
    const archive = s.note?.archive;
    if (!archive) return true;
    const key = archive.id + ':' + archive.version;
    if (!checked.has(key)) checked.set(key, currentArchive(db, archive));
    return checked.get(key);
  }));
  config.suggestions = config.suggestions.filter((_, i) => current[i]);
}

// Larger profiles rotate through bounded windows. Include projects and
// identity across windows so older decisions can still find their project.
function select(entries, config) {
  const seen = new Set((config.reflections ?? []).flatMap(page => page.refs));
  const eligible = entries.filter(e => e.body.length <= 400 && e.title.length <= 120);
  // Keep the cursor separate from the bounded annotation cache. Otherwise
  // evicting an older window can restart a sweep on an unchanged profile.
  const revision = stableId(eligible.map(e => e.key));
  const offset = config.reflectionProgress?.revision === revision ? config.reflectionProgress.offset : 0;
  const selection = eligible.filter(e => e.topic === 'Projects' || e.topic === 'About').slice(0, 8);
  const remaining = eligible.filter(e => !selection.includes(e));
  remaining.sort((a, b) => Number(b.pending) - Number(a.pending));
  let size = selection.reduce((sum, e) => sum + e.body.length, 0);
  const fits = e => selection.length < 60 && size + e.body.length <= 16000;
  let next = offset;
  for (; next < remaining.length; next++) {
    const e = remaining[next];
    if (seen.has(e.key)) continue;
    if (!fits(e)) break;
    selection.push(e);
    size += e.body.length;
  }
  const fresh = selection.some(e => !seen.has(e.key));
  // Fill spare capacity with context, including for a manual reanalysis.
  const selected = new Set(selection);
  for (const e of remaining) {
    if (selected.has(e)) continue;
    if (!fits(e)) break;
    selection.push(e);
    size += e.body.length;
  }
  return { selection, total: eligible.length, fresh, progress: { revision, offset: next } };
}

// Store only revision hashes and positions into approved evidence. Deletion,
// edits and expiry invalidate labels and links without copying source text.
function compact(selection, result) {
  const groups = [];
  for (const { topic, title, members } of result.groups) {
    const [label, value] = title.split(' · ');
    const source = selection[members[0]];
    if (!source || !value || !members.every(n => selection[n])) continue;
    const start = source.body.toLowerCase().indexOf(value.toLowerCase());
    if (start < 0 || source.body.slice(start, start + value.length).toLowerCase() !== value.toLowerCase()) continue;
    const subject = historyTitle(source.body).split(' · ')[0];
    if (!['About', 'Project', 'Preference', 'Decision', 'Workflow', 'Fact'].includes(label) && label !== subject) continue;
    groups.push({ topic, label, start, size: value.length, members });
  }
  const valid = new Set(groups.flatMap(g => g.members));
  const edges = result.edges.filter(e => valid.has(e.from) && valid.has(e.to));
  return { refs: selection.map(e => e.key), groups, edges };
}

export async function reflectProfile(store, profile, { organize = organizeWithBedrock, scheduled = false } = {}) {
  const db = records(store, profile);
  const { state, config } = await organizerState(db);
  if (!config.enabled || !config.model || !config.reflect) {
    if (scheduled) return;
    throw new FileError('Enable profile analysis in organizer settings first.', 409);
  }
  const expired = expire(config);
  const snapshot = async () => {
    const [rows, forgotten] = await Promise.all([store.organizerRows(profile), forgottenClaims(store, profile)]);
    await validSuggestions(store, profile, db, config, forgotten);
    const { entries } = evidenceFor(rows, config);
    return select(entries.filter(e => e.body.length <= 400 && !forgotten(e.body)), config);
  };
  const { selection, fresh, total, progress } = await snapshot();
  if (scheduled && !fresh && config.lastReflection) return;

  const keys = stableId(selection.map(e => e.key));
  const verify = async () => {
    const live = await snapshot();
    if (stableId(live.selection.map(e => e.key)) !== keys) throw stale();
    // Recheck consent after the potentially slow source reads.
    const [latest, active] = await Promise.all([organizerState(db), store.db
      ? store.db.prepare('SELECT 1 FROM profiles WHERE id=? AND archived_at IS NULL').get(profile)
      : store.profile(store.userId, profile)]);
    if (!active || !latest.config.enabled || !latest.config.model || !latest.config.reflect ||
        latest.state.generation !== state.generation) throw stale();
  };
  await verify();
  const result = selection.length ? await organize(selection.map(({ body, title, kind }) => ({ body, title, kind })))
    : { groups: [], edges: [] };
  const page = compact(selection, result);
  await verify();
  const pages = (config.reflections ?? []).filter(old => stableId(old.refs) !== keys);
  config.reflections = total === selection.length ? [page] : [page, ...pages].slice(0, 8);
  config.reflectionProgress = progress;
  config.lastReflection = { at: Date.now(), entries: selection.length, total, groups: page.groups.length, links: page.edges.length };
  await db.commit(state, [...expired, ['organizer', config]]);
  return config.lastReflection;
}
