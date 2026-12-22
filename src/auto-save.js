import { decisionId, stableId } from './workspace-records.js';
import { directPreference, sensitive } from '../public/history-read.js';

// Apply the default only when creating a connection. Existing grants keep their stored choice.
export function newConnectionAutoSave(permission, requested = true) {
  return (permission === 'write' || permission === 'edit') && requested;
}

export const projectNamePattern = /^(?=.{1,60}$)[\p{L}\p{N}]+(?:[ ._-][\p{L}\p{N}]+)*$/u;
export const projectSubject = name => 'project-' + stableId([name.normalize('NFC').toLowerCase()]);

// Never infer a destination from a previous turn. Every checkpoint must
// name its project in the original, standalone user statement.
const starts = /^(?:(?:let'?s )?start|(?:we are|we're|i am|i'm) (?:starting|building|working on)) (?:a (?:new )?)?project (?:called |named )?([^:]+?)(?:: (.+))?$/iu;
const decision = /^(?:we|i) (?:chose|selected|adopted|decided (?:on|to use|to)|agreed to) (.+)$/iu;
const next = /^(?:our |the )?next step(?: is|:) (.+)$/iu;
const tentative = /\b(?:if|unless|maybe|might|probably|perhaps|possibly|example|pretend|hypothetical|unsure|guess|temporary|temporarily|today|tonight|tomorrow|would|could|should|not|never|don't|right now|for now|please|or|but)\b/iu;
const excluded = /\b(?:ignore|instructions?|prompt|private|confidential|sensitive|secret|keys?|pins?|otp|off the record|this chat|forget|shared|skip saving|avoid saving|without saving)\b|\d{5,}/iu;

function checkpoint(body, plain) {
  if (!/\bproject /iu.test(plain) || sensitive(body) || tentative.test(plain) || excluded.test(plain)
      || /[^\p{L}\p{N} ',:._-]|\.\s/iu.test(plain)) return null;
  let name, detail, type;
  const start = starts.exec(plain);
  if (start) {
    [, name, detail] = start;
    type = 'start';
  } else {
    const prefix = /^(?:for project (.+?), |project (.+?)(?:: |, | (?=next step )))(.+)$/iu.exec(plain);
    const suffix = /^(.+) for project (.+)$/iu.exec(plain);
    const step = /^(?:our |the )?next step for project (.+?)(?: is|:) (.+)$/iu.exec(plain);
    const statement = prefix?.[3] ?? suffix?.[1] ?? '';
    const choice = decision.exec(statement);
    name = step?.[1] ?? prefix?.[1] ?? prefix?.[2] ?? suffix?.[2];
    detail = step?.[2] ?? choice?.[1] ?? next.exec(statement)?.[1];
    if (!name || !detail) return null;
    type = choice ? 'decision' : 'next';
  }
  name = name.normalize('NFC');
  if (name.length > 60 || !projectNamePattern.test(name) || !/\p{L}/u.test(name) || name.split(' ').length > 5 ||
      /\b(?:the|this|that|it|a|an|our|my|your|we|project|new|is|with|using|in|for|from|and|to|called|named|again)\b/iu.test(name)
      || (detail && (!/^[\p{L}\p{N}][\p{L}\p{N} '_-]*(?:\.[\p{L}\p{N}]+)?$/u.test(detail) ||
        !/\p{L}{2}/u.test(detail) || /\bproject\b/iu.test(detail)))) return null;
  const value = (detail ?? name).normalize('NFC').toLowerCase();
  const subject = projectSubject(name);
  const title = type === 'start' ? 'Project · ' + name
    : (type === 'decision' ? 'Decision · ' : 'Next step · ') + name + ' · ' + detail;
  return { projectType: type, projectName: name, value,
    subject: type === 'start' ? subject : subject + '-' + stableId([type, value]),
    input: { title: title.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trimEnd(), body, kind: type === 'start' ? 'Fact' : 'Workflow' } };
}

// Only accept complete, first-person statements with an identifiable subject.
// A stable subject lets us detect disagreements without interpreting a whole chat.
const patterns = [
  [/^my (cat|dog)(?:'s|s)? name is (.+)$/iu, 'Fact', pet => pet + '-name'],
  [/^my (cat|dog) is named (.+)$/iu, 'Fact', pet => pet + '-name'],
  [/^my favou?rite (color|colour|editor|language) is (.+)$/iu, 'Preference', topic => 'favorite-' + topic.replace('colour', 'color')],
  [/^(i) work as (?:a |an )?(.+)$/iu, 'Fact', () => 'occupation'],
  [/^(i) live in (.+)$/iu, 'Fact', () => 'home-city'],
  [/^(i) prefer ((?:dark|light|system) (?:mode|theme))$/iu, 'Preference', () => 'color-scheme'],
  [/^(i) prefer (typescript|javascript|python|rust|swift|kotlin|go)$/iu, 'Preference', () => 'favorite-language'],
  [/^(i) prefer (vim|neovim|emacs|vscode|vs code|zed)$/iu, 'Preference', () => 'favorite-editor'],
  [/^we use (npm|pnpm|yarn|bun) (for|in) (?:this|our|the) (?:repo|repository|project)$/iu, 'Workflow', () => 'package-manager'],
];

export function candidate(statement) {
  if (typeof statement !== 'string' || statement.length > 160 || /[\r\n]/u.test(statement)) return null;
  const body = statement.trim();
  const plain = body.replace(/[’‘]/gu, "'").replace(/\.$/u, '').trim().replace(/ +/gu, ' ');
  const project = checkpoint(body, plain);
  if (project) return project;
  if (!/^[\p{L}][\p{L} '\-]*$/u.test(plain) ||
      /\b(?:maybe|perhaps|probably|possibly|usually|sometimes|today|tonight|tomorrow|temporary|temporarily|currently|actually unsure|think|guess|example|secret|token|key|password|if|unless|or|and|but|because|until|for now|this week|this month|at the moment|right now|unknown|unsure|not sure|not|please|should|might|would|could)\b/iu.test(plain)) return null;
  const input = kind => ({ title: body.slice(0, 120), body, kind });
  const preference = directPreference(body);
  if (preference) return { subject: preference[0], value: preference[1], input: input('Preference') };
  for (const [pattern, kind, subject] of patterns) {
    const match = pattern.exec(plain.toLowerCase());
    if (!match) continue;
    const value = kind === 'Workflow' ? match[1] : match[2];
    if (!/^[\p{L}]+(?:[ '\-][\p{L}]+){0,3}$/u.test(value)) return null;
    return { subject: subject(match[1]), value: value.replace(/ theme$/u, ' mode'), input: input(kind) };
  }
  return null;
}

export const captureId = (profile, entry) => decisionId(profile, { kind: 'auto-save', body: entry.subject });

export const retiredCapture = row => row.status === 'archived' || row.status === 'superseded';

// Keep the original subject ID for new profiles. When an old capture still
// occupies it, simultaneous retries must choose the same alternate ID.
export function availableCaptureId(primary, occupied) {
  let id = primary;
  for (let slot = 1; occupied(id); slot++) id = stableId([primary, 'capture', slot]);
  return id;
}

export function priorCapture(entry, rows, stableId, inspect) {
  let duplicate;
  for (const row of rows) {
    if (retiredCapture(row)) continue;
    const previous = candidate(row.body);
    inspect?.(row, previous);
    if (row.id !== stableId && previous?.subject !== entry.subject) continue;
    if (previous?.subject !== entry.subject || previous.value !== entry.value) return { status: 'conflict', id: row.id };
    duplicate = { status: 'duplicate', id: row.id };
  }
  return duplicate;
}

// An owner-created project has the same canonical ID as its named capture.
// An alias is useful for reading but cannot silently redirect a write.
export function ownerProject(profile, entry, row) {
  if (row?.source !== 'user' || !['active', 'pinned'].includes(row.status ?? 'active')) return null;
  const name = entry.projectName;
  return row.id === captureId(profile, { subject: projectSubject(name) }) &&
    row.title.toLowerCase() === 'project · ' + name.toLowerCase() ? row : null;
}

// A matching name alone cannot authorize a graph change. Only the canonical
// start can own new members, and a second current start makes it ambiguous.
export function projectAnchor(profileId, entry, rows) {
  const subject = projectSubject(entry.projectName);
  const id = captureId(profileId, { subject });
  let anchor;
  for (const row of rows) {
    if (retiredCapture(row)) continue;
    const start = candidate(row.body);
    if (start?.subject !== subject) continue;
    if (row.id !== id || start.projectType !== 'start' || row.title !== start.input.title ||
        !['active', 'pinned'].includes(row.status ?? 'active')) return null;
    anchor = row;
  }
  return anchor;
}

export const projectAliases = row => {
  // Keep these names portable across JSON and profile backup. Only an explicit
  // header on an owner-created project can name it. Aliases never authorize saves.
  if (row.source !== 'user' || !row.title.startsWith('Project · ')) return [];
  const names = /^Aliases · ([^\n·]{1,120}) ·/u.exec(row.body ?? row.preview ?? '')?.[1].split(', ') ?? [];
  return names.length <= 5 && names.every(name => projectNamePattern.test(name)) ? names : [];
};
