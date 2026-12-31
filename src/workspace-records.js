import { mailContent, mailIntent, mailScore } from './mail-recall.js';
import { createHash } from 'node:crypto';
import { graphLinks } from './graph-storage.js';
import { directPreference } from '../public/history-read.js';

export const DEFAULT_PROFILES = Object.freeze(['Work', 'Personal']);

export function summarizeMemory({ body, links, graphVersion, status, ...record }, { includeLinks = false } = {}) {
  const characters = Array.from(body.replace(/\s+/gu, ' '));
  const preview = characters.length > 150 ? `${characters.slice(0, 150).join('')}…` : characters.join('');
  return { ...record, ...(status && status !== 'active' && { status }), ...(includeLinks && { links: graphLinks(links) }), preview };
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
const filler = new Set('a an the and i my me our we you your please tell what whats which who when where why how is are was were do does did can could would should to for with of in on at about use using remember have has this that'.split(' '));

export function words(text) {
  return text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/['’]s\b/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Word boundaries need not be spaces. Keep adjacent characters together
// for the final check, including combining Hangul syllables.
export const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const singleHan = /^\p{Script=Han}$/u;
export function infixTerm(term) {
  return cjk.test(term) && (singleHan.test(term) || Array.from(term.normalize('NFC')).length >= 2);
}

export function singular(term) {
  if (term === 'postgres') return term;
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

// These are alternatives for a question about a particular subject. They are
// directional: asking for light mode should never match dark mode via "theme".
const properties = new Map([
  ['theme', ['theme', 'dark mode', 'light mode', 'color scheme', 'colour scheme']],
  ['audience', ['audience', 'read', 'reader', 'readership', 'write for', 'written for', 'intended for', 'aimed at', 'meant for']],
  ['edit', ['edit', 'editor', 'editing', 'edited']],
  ['onboarding', ['onboarding', 'onboard', 'orientation', 'getting started', 'get started']],
  ['retention', ['retention', 'retain', 'retained', 'keep', 'kept', 'store', 'stored']],
  ['location', ['location', 'store', 'stored', 'save', 'saved', 'keep', 'kept', 'storage', 'folder', 'path']],
]);
const memoryAliases = new Map([
  ...aliases, ...properties,
  ['postgres', ['postgres', 'postgresql']],
  ['postgresql', ['postgresql', 'postgres']],
  ['rollback', ['rollback', 'revert', 'undo']],
  ['retained-snapshot', ['snapshot', 'backup']],
]);
// These longer forms share the indexed prefix. Keep ordinary prefix
// completion for a keyword like "auth" but avoid matching "author" in a question.
const questionAliases = new Map([
  ...memoryAliases,
  ['config', ['config', 'configuration']],
  ['auth', ['auth', 'authentication', 'authorization']],
]);
const memoryPhrases = new Set([...memoryAliases.values()].flat().filter(term => term.includes(' ')));
const timePeriod = /\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|forever|indefinitely|until)\b/iu;

function phraseTerms(tokens, keepWords = false) {
  const terms = [];
  for (let i = 0; i < tokens.length; i++) {
    const pair = tokens[i] + ' ' + tokens[i + 1];
    if (keepWords ? memoryPhrases.has(pair) : aliases.has(pair)) {
      if (keepWords) terms.push(tokens[i], tokens[i + 1]);
      terms.push(pair);
      i++;
    } else terms.push(tokens[i]);
  }
  return terms;
}

export function candidateTerms(terms, vocabulary = memoryAliases) {
  return [...new Set(terms.flatMap(term => {
    if (term === 'package-manager') return [...packageWords, 'package', 'install', 'dependency'];
    if (term === 'response-length') return ['answer', 'reply', 'replies', 'response'];
    if (term === 'seat-preference') return ['seat'];
    const variants = vocabulary.get(term) ?? [term];
    // One significant word is enough to retrieve a phrase candidate. Avoid
    // pulling every note containing "for" or "at" into an audience lookup.
    if (vocabulary === memoryAliases && properties.has(term)) {
      return variants.map(variant => variant.split(' ').reduce((a, b) => a.length >= b.length ? a : b));
    }
    return variants.flatMap(variant => variant.split(' '));
  }))];
}

// “Is used to install” describes current behavior. “We used to install”
// asks about the past. Keep ordinary subjects such as shell history intact.
const historyCue = /\b(?:history of|(?:decision|change) history|historical|previous(?:ly)?|formerly|superseded|replaced|(?:we|i|they|you|it) used to|used to be|did (?:we|i|they|you) use to|before(?=\W*$)|(?:mov(?:e|ed)(?: away)?|migrat(?:e|ed)|switch(?:ed)?|chang(?:e|ed)) from)\b/iu;
export function isHistoricalQuery(query) {
  return historyCue.test(query);
}

export function recallEligible(row, historical) {
  return row.status !== 'archived' && (row.status !== 'superseded' || historical);
}

// Keep the subject of the question. Collapse the words asking for a specific
// property into one term so a single synonym cannot count as multiple hits.
function memoryQuestion(topic) {
  let text = topic
    .replace(/^(?:the )?user (?:wants|needs) to (?:know about|check on|prepare for a meeting with|plan a trip to)\s+/iu, '')
    .replace(/\s+[—–-]\s+what (?:should (?:we|i) know(?: about (?:it|them|him|her))?|have we tried before)\??$/iu, '')
    .replace(/^(?:please )?tell me (?:all )?about\s+/iu, '')
    .replace(/^what (?:did (?:we|i) decide|should (?:we|i) know|do you know) about\s+/iu, '')
    .replace(/^why (?:did|do) (?:we|i) (?:choose|pick|select)\s+/iu, '')
    .replace(/\b(?:works?|working|runs?|running|operates?|operating) without (?:an? )?(?:network|internet)(?: connection)?\b/iu, 'offline')
    .replace(/\b(?:undo|roll back) (?:a |the )?(?:bad |failed )?(.+? )?(?:rollout|deployment)\b/iu, 'rollback $1')
    .replace(/\bwho (?:reads|will read|should read)\b/iu, 'audience')
    .replace(/\bwho (?:is|are) (?:the )?(?:(?:intended|target) )?readers? (?:of|for)\b/iu, 'audience')
    .replace(/\b(?:gets?|getting) (?:the )?new ([^?!.]+?) started\b/iu, 'onboarding $1')
    .replace(/\b(?:written for|intended for|aimed at|meant for)\b/iu, 'audience');
  if (/\b(?:get|getting) started\b/iu.test(text) && /\b(?:new|helps?|helping)\b/iu.test(text)) {
    text = text.replace(/\b(?:get|getting) started\b/iu, 'onboarding')
      .replace(/\b(?:new|helps?|helping)\b/giu, ' ');
  }
  const duration = /\bhow (?:long|many (?:days|weeks|months|years))\b/iu;
  const storage = /\b(?:keep|kept|retain|retained|store|stored)\b/iu;
  if (duration.test(text) && storage.test(text)) {
    text = text.replace(duration, 'retention').replace(storage, ' ');
  } else if (/\bwhere\b/iu.test(text)) {
    // Restrict active verbs to their verb slot so "app store link" stays intact.
    text = text.replace(/\b(?:kept|stored|saved)\b/iu, 'location')
      .replace(/\b(where (?:do|does|did|can|could|will|would|should) (?:the )?\w+) (?:keep|store|save)\b/iu, '$1 location');
  }
  if (/\bretention\b/iu.test(text)) {
    text = text.replace(/\b(?:policy|period)\b/iu, ' ');
  }
  return text.trim() || topic;
}

function queryTerms(query, memory) {
  // The prompt hook sends word tokens, so the service name may arrive as "memrize ai".
  const question = query.replace(/^\s*(?:please\s+)?use memrize[.\s]+ai to (?:look up|find|search for|answer this question)\b[\s:,.]*/iu, '')
    .replace(/^\s*using (?:this |my |our )?(?:project[’']s )?memrize[.\s]+ai (?:connection|profile|workspace)\b[\s:,.]*/iu, '')
    .replace(/[\s?.!]+(?:please )?(?:look up|find|retrieve) (?:the |my |our )?(?:saved |stored )?(?:decision|note|brief|memory|answer) (?:in|from) memrize[.\s]+ai[\s.!?]*$/iu, '')
    .replace(/^\s*according to (?:the |my |our )?saved\s+/iu, '')
    .replace(/\b(who|what) is it for\b/giu, '$1')
    .replace(/\b(who|what|which) needs? to\b/giu, '$1');
  const subject = packageQuestion.test(question);
  const topic = question.replace(historyCue, ' ').trim() || question;
  const text = memory && !subject ? memoryQuestion(topic) : topic;
  const tokens = phraseTerms(words(subject ? text.replace(packageQuestion, '') : text));
  const meaningful = tokens.filter(term => !filler.has(term));
  // A short topic from chat can omit the question words. Preserve any
  // qualifier such as a person's name or a particular trip by matching only
  // standalone preference questions here.
  if (memory) {
    const focus = meaningful.join(' ');
    if (/^(?:seat(?:ing)? preferences?|preferred seats?)$/u.test(focus)) return ['seat-preference'];
    if (/^(?:long (?:answers?|reply|replies|responses?) be|(?:preferred )?(?:answer|reply|response) length(?: prefer)?)$/u.test(focus)) {
      return ['response-length'];
    }
  }
  const terms = (meaningful.length || subject ? meaningful : tokens).map(singular);
  if (subject) {
    const focused = terms.filter(term => !['here', 'project', 'repo', 'repository'].includes(term));
    return ['package-manager', ...new Set(focused)].slice(0, 12);
  }
  const retained = memory && terms.includes('retention');
  return [...new Set(terms.map(term => retained && term === 'snapshot' ? 'retained-snapshot' : term))].slice(0, 12);
}

export function searchTerms(query) {
  return queryTerms(query, true);
}

// Equivalent questions such as "who approves" and "who signs off" should
// require the same evidence even when only one contains a phrase.
const phraseConcept = term => aliases.get(term)?.some(variant => variant.includes(' '));

// Retrieve candidate notes by individual tokens, but check complete aliases
// in document excerpts. "Mode" by itself is not evidence for "light mode".
export function documentTerms(query) {
  return queryTerms(query, false).map(term => ({
    variants: aliases.get(term) ?? candidateTerms([term], aliases),
    phrase: phraseConcept(term),
  }));
}

// Titan v2 produces normalized vectors. Strong matches can stand alone. We
// require corroborating words for weaker matches and never promote a miss
// just because a note is new, pinned or connected to a relevant result.
const semanticThreshold = 0.43;
const corroboratedThreshold = 0.41;

export function lexicalMinimum(terms) {
  return Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 2 / 3)));
}

// "Who repairs the garden press?" asks for an action and an object.
// Give each its own evidence threshold. Otherwise two topic words alone
// can satisfy a three-term question, or the action can mask a wrong subject.
function questionAction(tokens, terms) {
  const [lead, verb, pronoun, operation] = tokens;
  const action = lead === 'who' ? verb
    : lead === 'where' && ['do', 'did', 'should', 'can', 'could', 'will', 'would'].includes(verb)
      && ['i', 'we', 'you'].includes(pronoun) ? operation : null;
  if (!action || filler.has(action) || terms.length < 2 || singular(action) !== terms[0]
      || properties.has(terms[0])) return null;
  return { term: terms[0], inflected: lead === 'who' && action !== terms[0] && !aliases.has(terms[0]) ? action : null };
}

function verbMatch(tokens, action) {
  if (action === 'own' && tokens.includes('ownership')) return true;
  const progressive = action.replace(/e$/u, '') + 'ing';
  const suffix = action.endsWith('e') ? /^(?:r|d)$/u : /^(?:er|or|ed)$/u;
  return tokens.some((word, i) => {
    // "Lee is training the team" identifies a person. "Team training" alone doesn't.
    if (word === progressive) return /^(?:am|is|are|was|were|been)$/u.test(tokens[i - 1]);
    return word.startsWith(action) && suffix.test(word.slice(action.length));
  });
}

function supportsAction({ term, inflected }, title, body) {
  // Singularization conflates a verb such as "pressures" with the noun
  // in "the pressure gauge". Accept the full verb or a bare verb with
  // an object, including instructions and plural subjects. A following
  // copula, as in "the light meter is", also indicates a noun.
  return [title, body].some(tokens => tokens.includes(inflected) || verbMatch(tokens, term) || tokens.some((word, i) =>
    word === term && i + 1 < tokens.length
      && !['a', 'an', 'the', 'its', 'our', 'my'].includes(tokens[i - 1])
      && !['is', 'are', 'was', 'were'].includes(tokens[i + 1])));
}

function matchesConcept(term, row, title, body) {
  if (term === 'package-manager') return packageQuestion.test(row.title + ' ' + row.body)
    || packageWords.some(word => title.includes(word) || body.includes(word));
  if (term !== 'seat-preference' && term !== 'response-length') return false;
  if (directPreference(row.body)?.[0] === term) return true;
  // Explicitly titled or manually written preferences are also valid evidence.
  const label = term === 'seat-preference' ? /\b(?:seat(?:ing)? preferences?|preferred seats?)\b/iu
    : /\b(?:answer|reply|response) length\b/iu;
  return label.test(row.title) || label.test(row.body);
}

export function rankMemories(rows, terms, query = '', similarity = () => 0) {
  const intent = mailIntent(terms);
  const queryWords = words(query);
  const phrase = queryWords.length > 1 ? ' ' + queryWords.join(' ') + ' ' : null;
  const historical = isHistoricalQuery(query);
  // Matching "retention" and "backup" alone must not qualify a note for a
  // question about payroll backups. Require the usual coverage of the subject.
  const action = questionAction(queryWords, terms);
  const subjects = terms.filter(term => !properties.has(term) && term !== action?.term);
  const minimumSubject = lexicalMinimum(subjects);
  const question = /^(?:who|what|which|when|where|why|how)\b|\?\s*$/iu.test(query.trim());
  const vocabulary = !subjects.length ? aliases : question ? questionAliases : memoryAliases;
  // A named subject in a question cannot be substituted with a different
  // project just because both notes cover the other words in the question.
  const named = question ? (query.match(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}]+/gu) ?? []).flatMap(words).map(singular) : [];
  const attribute = /^what(?:['’]s| is| are) (?:the )?([\p{L}\p{N}]+) (?:for|of)\b/iu.exec(query)?.[1];
  const requested = attribute && singular(words(attribute)[0]);
  const required = terms.filter(term => properties.has(term) || phraseConcept(term) || term === action?.term
    || term === requested || named.includes(term));
  const why = /^why\b/iu.test(query);
  // A partial ticket number or neighboring version is not the requested ID,
  // even when the embedding is very close. Compare whole contiguous tokens.
  const identifiers = query.length <= 200 ? (query.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/giu) ?? [])
    .filter(value => value.length >= 4 && /[a-z]/iu.test(value) && /[0-9]/u.test(value)) : [];
  const identifier = identifiers.length === 1 && ' ' + words(identifiers[0]).join(' ') + ' ';
  const now = Date.now();
  function relevance(row) {
    if (!recallEligible(row, historical)) return 0;
    const mail = mailContent(row);
    if (mail && intent) return mailScore(mail, intent, terms);
    const titleWords = words(row.title);
    const bodyWords = words(mail && !terms.includes('gmail') ? mail.body : row.body);
    if (identifier && ![titleWords, bodyWords].some(list => (' ' + list.join(' ') + ' ').includes(identifier))) return 0;
    const title = phraseTerms(titleWords, true).map(singular);
    const body = phraseTerms(bodyWords, true).map(singular);
    let matched = 0;
    let subjectHits = 0;
    let requiredHits = 0;
    let quality = 0;
    for (const term of terms) {
      const variants = vocabulary.get(term);
      let score = 0;
      const literal = term === 'retained-snapshot' ? 'snapshot' : term;
      if (title.includes(literal)) score = 6;
      else if (body.includes(literal)) score = 5;
      else if (infixTerm(term)) {
        const contains = word => word.normalize('NFC').includes(term.normalize('NFC'));
        if (title.some(contains)) score = 4;
        else if (body.some(contains)) score = 3;
      }
      else if (matchesConcept(term, row, title, body)) score = 4;
      else if (variants) {
        // "Keep files in this folder" describes a location, not a duration.
        if (term === 'retention' && !timePeriod.test(row.title + ' ' + row.body)) continue;
        if (variants.some(word => title.includes(word))) score = 4;
        else if (variants.some(word => body.includes(word))) score = 3;
        else if (term === 'location' && /\b(?:is|are) (?:in|on|at)\b/iu.test(row.body)) score = 3;
      }
      if (!score && term === action?.term) {
        if (verbMatch(title, term)) score = 4;
        else if (verbMatch(body, term)) score = 3;
      } else if (!question && !score && !variants) {
        if (title.some(word => word.startsWith(term))) score = 2;
        else if (body.some(word => word.startsWith(term))) score = 1;
      }
      if (score) {
        matched++;
        if (required.includes(term)) requiredHits++;
        if (subjects.includes(term)) subjectHits++;
      }
      quality += score;
    }
    const focused = subjectHits >= minimumSubject && requiredHits === required.length
      && (!action?.inflected || supportsAction(action, titleWords, bodyWords));
    const lexical = matched > 0 && matched >= lexicalMinimum(terms) && focused;
    const cosine = Math.min(1, Math.max(0, similarity(row) || 0));
    const exactTitle = queryWords.length > 0 && queryWords.join(' ') === titleWords.join(' ');
    const corroborated = quality >= 3 && (!question || focused);
    if (!exactTitle && !lexical && cosine < (corroborated ? corroboratedThreshold : semanticThreshold)) return 0;
    let phraseBonus = 0;
    const titlePhrase = ' ' + titleWords.join(' ') + ' ';
    if (phrase && (titlePhrase.includes(phrase) || (titleWords.length > 1 && phrase.includes(titlePhrase)))) phraseBonus = 2;
    else if (phrase && (' ' + bodyWords.join(' ') + ' ').includes(phrase)) phraseBonus = 1;
    const text = (matched * 55 + quality * 3) / Math.max(1, terms.length);
    const ageDays = Math.max(0, now - (row.updatedAt ?? 0)) / 86_400_000;
    const explanation = why && /\b(?:because|so that|in order to|due to)\b/iu.test(row.body);
    return (exactTitle ? 120 : 0) + text + phraseBonus * 3 + cosine * 20 + (explanation ? 2 : 0)
      + (row.status === 'pinned' ? 3 : 0) + 1 / (1 + ageDays / 30);
  }
  const matches = rows.map(row => ({ row, score: relevance(row), time: mailContent(row)?.at || row.updatedAt })).filter(item => item.score > 0);
  const ids = new Set(matches.map(item => item.row.id));
  for (const item of matches) {
    // Count a connection once, regardless of the number of edges or cycles.
    if (item.row.links?.some(link => link.type !== 'contradicts' && link.type !== 'supersedes'
      && ids.has(link.from === item.row.id ? link.to : link.from))) item.score += 2;
  }
  return matches
    .sort((a, b) => b.score - a.score || b.time - a.time || b.row.id.localeCompare(a.row.id))
    .map(item => item.row);
}

// A challenge is a short-lived synthetic lookup. Its answer never enters
// memory storage, embeddings, history, suggestions or normal search rankings.
export function recallChallenge(profile, connection, now = Date.now(), nonce = crypto.randomUUID().slice(0, 8)) {
  const stamp = now.toString(36);
  const id = stableId(['connection-test', profile, connection, stamp, nonce]);
  return { id, question: 'Memrize check ' + stamp + '-' + nonce + '-' + id.slice(-12) };
}

export function testLookup(profile, connection, query, full = false, now = Date.now()) {
  const match = /\bmemrize check ([a-z0-9]{8,10})-([a-f0-9]{8})-([a-f0-9]{12})\b/u.exec(query?.toLowerCase());
  if (!match) return;
  const at = parseInt(match[1], 36);
  const { id, question } = recallChallenge(profile, connection ?? 'desktop', at, match[2]);
  if (at > now || now - at >= 300000 || question.toLowerCase() !== match[0]) return [];
  const text = 'Connection verified. This temporary check is not a saved memory.';
  return [{ id, title: 'Memrize connection check', kind: 'Note', source: 'agent', sourceLabel: 'Memrize',
    createdAt: at, updatedAt: at, version: 1, status: 'active', ...(full ? { body: text } : { preview: text }) }];
}
