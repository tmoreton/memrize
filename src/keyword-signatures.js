import { mailIntent, mailTopic } from './mail-recall.js';
import { candidateTerms, cjk, infixTerm, singleHan, singular, words } from './workspace-records.js';

// Hash collisions only add candidates. Eligibility and ranking always use
// the current title and body.
function signature(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash ^ hash >>> 16;
}

export const titleSignature = title => signature('#' + words(title).join(' '));

// Index adjacent pairs and individual Han characters that can be words on
// their own. Probe one signature and verify the full term during ranking.
const pair = (a, b) => signature('~' + a + b);

export function keywordSignatures({ title, body }) {
  const ids = new Set([titleSignature(title)]);
  for (const word of words(title + ' ' + body)) {
    const term = singular(word);
    for (let n = 1; n <= Math.min(3, term.length); n++) ids.add(signature(term.slice(0, n)));
    if (infixTerm(term)) {
      const letters = Array.from(term.normalize('NFC'));
      for (const letter of letters) if (singleHan.test(letter)) ids.add(signature(letter));
      for (let i = 1; i < letters.length; i++) {
        if (cjk.test(letters[i - 1]) || cjk.test(letters[i])) ids.add(pair(letters[i - 1], letters[i]));
      }
    }
  }
  return ids;
}

// Multiple variants of one term count as one hit for the coverage threshold.
export function signatureGroups(terms) {
  const keyword = { invoice: 'invoice', bill: 'due', autopay: 'payment', refund: 'refund',
    dispute: 'dispute', topic: mailTopic(terms) }[mailIntent(terms)];
  const extra = keyword ? [signature(keyword.slice(0, 3))] : [];
  return terms.map(term => {
    if (infixTerm(term) && !singleHan.test(term)) {
      const letters = Array.from(term.normalize('NFC'));
      const i = Math.max(1, letters.findIndex(letter => cjk.test(letter)));
      return [...extra, pair(letters[i - 1], letters[i])];
    }
    return [...extra, ...new Set(candidateTerms([term]).map(word => signature(singular(word).slice(0, 3))))];
  });
}
