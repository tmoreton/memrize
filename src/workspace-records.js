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
