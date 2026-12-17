import { mailIntent, mailTopic } from './mail-recall.js';
import { candidateTerms, singular, words } from './workspace-records.js';

// Hash collisions only add candidates. Eligibility and ranking always use
// the current title and body.
function signature(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash ^ hash >>> 16;
}

export const titleSignature = title => signature('#' + words(title).join(' '));

export function keywordSignatures({ title, body }) {
  const ids = new Set([titleSignature(title)]);
  for (const word of words(title + ' ' + body)) {
    const term = singular(word);
    for (let n = 1; n <= Math.min(3, term.length); n++) ids.add(signature(term.slice(0, n)));
  }
  return ids;
}

// Multiple variants of one term count as one hit for the coverage threshold.
export function signatureGroups(terms) {
  const keyword = { invoice: 'invoice', bill: 'due', autopay: 'payment', refund: 'refund',
    dispute: 'dispute', topic: mailTopic(terms) }[mailIntent(terms)];
  const extra = keyword ? [signature(keyword.slice(0, 3))] : [];
  return terms.map(term => [...extra, ...new Set(candidateTerms([term]).map(word => signature(singular(word).slice(0, 3))))]);
}
