export const DEFAULT_PROFILES = Object.freeze(['Work', 'Personal']);

export function summarizeMemory({ body, ...record }) {
  const characters = Array.from(body.replace(/\s+/gu, ' '));
  const preview = characters.length > 150 ? `${characters.slice(0, 150).join('')}…` : characters.join('');
  return { ...record, preview };
}
