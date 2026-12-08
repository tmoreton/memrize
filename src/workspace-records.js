export const DEFAULT_PROFILES = Object.freeze(['Work', 'Personal']);

export function summarizeMemory({ body, ...record }) {
  const characters = Array.from(body.replace(/\s+/gu, ' '));
  const preview = characters.length > 150 ? `${characters.slice(0, 150).join('')}…` : characters.join('');
  return { ...record, preview };
}

export function snapshot(memory, editor) {
  const { version, title, body, kind, updatedAt } = memory;
  return { version, title, body, kind, updatedAt, editor: editor ?? (version === 1 ? memory.sourceLabel : null) };
}

export function priorVersions(history, previous) {
  return [previous, ...history.slice(0, 9)];
}

export function contentKey({ kind, title, body }) {
  return JSON.stringify([kind, title, body]);
}

// Keep tokenization and ordering identical for dashboard searches and agent recall.
const filler = new Set('a an the i my me our we you your please tell what whats which who when where how is are was were do does did can could would should to for with of in on at about use using remember have has this that'.split(' '));

function words(text) {
  return text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/['’]s\b/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function searchTerms(query) {
  const tokens = words(query);
  const meaningful = tokens.filter(term => !filler.has(term));
  const terms = (meaningful.length ? meaningful : tokens).map(term => {
    if (term === 'named') return 'name';
    if (/^[a-z]{3,}s$/u.test(term) && !/(ss|us|is)$/u.test(term)) return term.slice(0, -1);
    return term;
  });
  return [...new Set(terms)].slice(0, 12);
}

export function rankMemories(rows, terms) {
  function relevance(row) {
    const title = words(row.title);
    const body = words(row.body);
    let matched = 0;
    let quality = 0;
    for (const term of terms) {
      const score = title.includes(term) ? 4 : title.some(word => word.startsWith(term)) ? 3
        : body.includes(term) ? 2 : Number(body.some(word => word.startsWith(term)));
      if (score) matched++;
      quality += score;
    }
    return matched >= Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 2 / 3))) ? matched * 100 + quality : 0;
  }
  return rows.map(row => ({ row, score: relevance(row) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt || b.row.id.localeCompare(a.row.id))
    .map(item => item.row);
}

export const recallSample = {
  title: 'Trailhead project check-in', kind: 'Fact', body: 'The Trailhead project check-in is on Thursday.',
};
export const recallQuestion = 'When is the Trailhead project check-in?';

export function sampleResult(items) {
  return items.find(item => item.title === recallSample.title && item.kind === recallSample.kind && item.preview === recallSample.body)?.id;
}
