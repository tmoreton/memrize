import { createHash } from 'node:crypto';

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

// Retries from either agent converge on one record within the same profile.
export function decisionId(profileId, input) {
  return stableId([profileId, input.kind, input.body.toLowerCase()]);
}

export function stableId(parts) {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.toString('hex').replace(/^(........)(....)(....)(....)(............)$/u, '$1-$2-$3-$4-$5');
}

// Keep tokenization and ordering identical for dashboard searches and agent recall.
const filler = new Set('a an the and i my me our we you your please tell what whats which who when where how is are was were do does did can could would should to for with of in on at about use using remember have has this that'.split(' '));

function words(text) {
  return text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/['’]s\b/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

function singular(term) {
  if (term === 'named') return 'name';
  if (term === 'repositories') return 'repository';
  if (/^[a-z]{3,}s$/u.test(term) && !/(ss|us|is)$/u.test(term)) return term.slice(0, -1);
  return term;
}

// Treat a dependency-install question as a package-manager lookup on both backends.
const packageWords = ['pnpm', 'npm', 'yarn', 'bun'];
const packageQuestion = /\b(?:package manager|dependency installer|install(?:ing)? (?:the |project )?(?:dependencies|packages))\b/iu;

// Apply the same vocabulary to the query, the local FTS lookup and the final ranking.
const aliases = new Map();
for (const group of [
  ['approve', 'approves', 'approved', 'approval', 'approvals', 'sign off', 'signs off', 'signed off', 'signoff'],
  ['deploy', 'deployed', 'deploying', 'deployment', 'deployments', 'software release', 'releasing software'],
  ['repo', 'repos', 'repository', 'repositories'],
  ['dark mode', 'dark theme'], ['light mode', 'light theme'],
  ['cat', 'cats', 'feline'], ['dog', 'dogs', 'canine'],
  ['name', 'named', 'called'],
]) {
  for (const term of group) aliases.set(term, group);
}

function phraseTerms(tokens, keepWords = false) {
  const terms = [];
  for (let i = 0; i < tokens.length; i++) {
    const pair = tokens[i] + ' ' + tokens[i + 1];
    if (aliases.has(pair)) {
      if (keepWords) terms.push(tokens[i], tokens[i + 1]);
      terms.push(pair);
      i++;
    } else terms.push(tokens[i]);
  }
  return terms;
}

export function candidateTerms(terms) {
  return [...new Set(terms.flatMap(term => term === 'package-manager'
    ? [...packageWords, 'package', 'install', 'dependency']
    : (aliases.get(term) ?? [term]).flatMap(variant => variant.split(' '))))];
}

export function searchTerms(query) {
  // The prompt hook sends word tokens, so the service name may arrive as "memrize ai".
  const question = query.replace(/^\s*(?:please\s+)?use memrize[.\s]+ai to (?:look up|find|search for|answer this question)\b[\s:,.]*/iu, '')
    .replace(/^\s*using (?:this |my |our )?(?:project[’']s )?memrize[.\s]+ai (?:connection|profile|workspace)\b[\s:,.]*/iu, '')
    .replace(/[\s?.!]+(?:please )?(?:look up|find|retrieve) (?:the |my |our )?(?:saved |stored )?(?:decision|note|brief|memory|answer) (?:in|from) memrize[.\s]+ai[\s.!?]*$/iu, '')
    .replace(/^\s*according to (?:the |my |our )?saved\s+/iu, '')
    .replace(/\b(who|what) is it for\b/giu, '$1')
    .replace(/\b(who|what|which) needs? to\b/giu, '$1');
  const subject = packageQuestion.test(question);
  const tokens = phraseTerms(words(subject ? question.replace(packageQuestion, '') : question));
  const meaningful = tokens.filter(term => !filler.has(term));
  const terms = (meaningful.length || subject ? meaningful : tokens).map(singular);
  if (subject) {
    const focused = terms.filter(term => !['here', 'project', 'repo', 'repository'].includes(term));
    return ['package-manager', ...new Set(focused)].slice(0, 12);
  }
  return [...new Set(terms)].slice(0, 12);
}

export function rankMemories(rows, terms, query = '') {
  const queryWords = words(query);
  const phrase = queryWords.length > 1 ? ' ' + queryWords.join(' ') + ' ' : null;
  function relevance(row) {
    const titleWords = words(row.title);
    const bodyWords = words(row.body);
    const title = phraseTerms(titleWords, true).map(singular);
    const body = phraseTerms(bodyWords, true).map(singular);
    let matched = 0;
    let quality = 0;
    for (const term of terms) {
      const concept = term === 'package-manager' && (packageQuestion.test(row.title + ' ' + row.body)
        || packageWords.some(word => title.includes(word) || body.includes(word)));
      const variants = aliases.get(term);
      let score = 0;
      if (title.includes(term)) score = 6;
      else if (body.includes(term)) score = 5;
      else if (concept) score = 4;
      else if (variants) {
        if (variants.some(word => title.includes(word))) score = 4;
        else if (variants.some(word => body.includes(word))) score = 3;
      } else if (title.some(word => word.startsWith(term))) score = 2;
      else if (body.some(word => word.startsWith(term))) score = 1;
      if (score) matched++;
      quality += score;
    }
    if (matched < Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 2 / 3)))) return 0;
    let phraseBonus = 0;
    if (phrase && (' ' + titleWords.join(' ') + ' ').includes(phrase)) phraseBonus = 2;
    else if (phrase && (' ' + bodyWords.join(' ') + ' ').includes(phrase)) phraseBonus = 1;
    return (matched * 100 + quality) * 10 + phraseBonus;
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
