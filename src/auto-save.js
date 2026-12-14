import { decisionId, stableId } from './workspace-records.js';
import { directPreference } from '../public/history-read.js';

// Apply the default only when creating a connection. Existing grants keep their stored choice.
export function newConnectionAutoSave(permission, requested = true) {
  return (permission === 'write' || permission === 'edit') && requested;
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

export function priorCapture(entry, rows, stableId) {
  let duplicate;
  for (const row of rows) {
    if (retiredCapture(row)) continue;
    const previous = candidate(row.body);
    if (row.id !== stableId && previous?.subject !== entry.subject) continue;
    if (previous?.subject !== entry.subject || previous.value !== entry.value) return { status: 'conflict', id: row.id };
    duplicate = { status: 'duplicate', id: row.id };
  }
  return duplicate;
}
