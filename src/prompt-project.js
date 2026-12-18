// Prompt routing is opt-in and read-only. A name here is a search hint. Only
// an unambiguous project in the connection's profile can establish a scope.
import { projectNamePattern } from './auto-save.js';

const first = /\b(?:first|original|initial) (?:project|task)\b/iu;
const previous = /\b(?:previous|prior|last|earlier) (?:project|task)\b|^(?:please )?go back$/iu;
const before = /\b(?:project|task) (?:just )?before (.+?)(?= (?:what|when|where|who|which|how|and)\b|$)/iu;
const resume = /\b(?:(?:go )?back to|switch to|return to|resume|revisit|continue with|pick up|catch me up on)\b/iu;
const pronoun = /\b(?:it|its|this project|that project|that one|this task|that task|same project)\b/iu;
const progress = /\b(?:next steps?|what(?:'s| is) next|what now|next action|to do next)\b/iu;
const decision = /\b(?:decide[ds]?|decisions?|chose|choose|agreed on)\b/iu;
const recap = /\b(?:left off|leave off|catch me up|pick .+ back up|recap|bring me up to speed|where (?:are|were) we)\b/iu;
const boundary = /^(?:a|an|the|what|which|who|how|why|where|when|is|are|and|or|we|i|our|my|its?|please|project|for|to|about|on|tell|show|give|let|do|does|did|can|could|would|should|switch|return|back|resume|revisit|continue|pick|catch|go|use|current|latest|previous|first|next|remind|compare|explain|summarize|find|check|look|now|then|what's|let's)$/iu;

function projectHints(text) {
  const hints = new Set();
  const add = value => {
    const name = value?.trim().replace(/^(?:the )?project /iu, '').replace(/['’]s$/iu, '');
    if (name && !boundary.test(name) && !pronoun.test(name) && name.length <= 60 && projectNamePattern.test(name)) {
      hints.add(name.toLowerCase());
    }
  };
  // Accept multi-word proper names, including ones outside the usual "Project X" syntax.
  let run = [];
  for (const word of [...text.split(' '), '']) {
    if (/^\p{Lu}/u.test(word) && !boundary.test(word)) run.push(word);
    else if (run.length) {
      add(run.join(' '));
      run = [];
    }
  }
  if (!hints.size) {
    // Preserve lowercase names when the user identifies the project by its position.
    add(/\bpick (.+?) back up\b/iu.exec(text)?.[1]);
    add(/\b(?:project|back to|switch to|return to|resume|revisit|catch me up on|for|owns|continue with) (.+?)(?= (?:what|which|who|how|where|and|does|is|are)\b|$)/iu.exec(text)?.[1]);
    add(/\b([\p{L}\p{N}._-]+)['’]s\b/u.exec(text)?.[1]);
  }
  return [...hints];
}

export function projectPrompt(query) {
  const text = query.replace(/[?!,;:]+/gu, ' ').replace(/\.(?=\s|$)/gu, ' ').replace(/\s+/gu, ' ').trim();
  const prior = before.exec(text);
  const reference = prior ? 'before' : first.test(text) ? 'first' : previous.test(text) ? 'previous' : undefined;
  const names = prior ? [prior[1]] : projectHints(text);
  const returning = resume.test(text) || recap.test(text);
  const follows = pronoun.test(text) || progress.test(text) || decision.test(text)
    || /^(?:and|also|what about|how about)\b/iu.test(text);
  const explicit = returning || /\bproject \p{Lu}/u.test(text) || /^project /iu.test(text);
  return { names, reference, returning, follows, explicit };
}

// Strip the routing phrase before ranking inside the confirmed membership.
// An empty topic means a handoff, which needs the latest task AND decision.
export function projectTopic(query, name) {
  if (recap.test(query) || (progress.test(query) && decision.test(query))) return '';
  let topic = query.toLowerCase().replace(/[?!,;:]+/gu, ' ')
    .replace(/\b(?:project|task) (?:just )?before .+?(?= (?:what|where|when|which|who|how|and)\b|$)/u, ' ')
    .replace(/\b(?:first|original|initial|previous|prior|last|earlier) (?:project|task)(?: we (?:discussed|worked on|started))?\b/u, ' ')
    .replace(/['’]s\b/gu, ' ');
  // Literal, complete names only. A project called "Art" must not change "start".
  const padded = ' ' + topic.replace(/\.(?=\s|$)/gu, ' ').replace(/\s+/gu, ' ') + ' ';
  topic = padded.replace(' ' + name.toLowerCase() + ' ', ' ')
    .replace(resume, ' ').replace(/\b(?:go back|pick up|this task|that task|that one|same project)\b/gu, ' ')
    .replace(/\b(?:project|its?|current|latest|last|again|also|now|instead)\b/gu, ' ')
    .replace(/\b(?:who owns|who is responsible for|who manages)\b/gu, 'owner')
    .replace(/\b(?:what (?:is )?next|next action|to do next)\b/gu, 'next step')
    .replace(/\b(?:decided?|chose|choose|agreed on)\b/gu, 'decision')
    .replace(/\s+/gu, ' ').trim();
  return topic.split(' ').some(word => word && !boundary.test(word)) ? topic : '';
}
