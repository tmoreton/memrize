// The history endpoint stamps automatic captures with the provider and
// grant. Leave owner-approved imports and subsequent edits alone.
export function isSyncedHistory({ source, sourceLabel, version }) {
  return source === 'agent' && version === 1 &&
    (/^(?:Codex|Claude Code|ChatGPT|Claude|Markdown) · Sync · .+/u.test(sourceLabel) ||
      /^(?:Conversation|Agent) · Sync · Memory organizer$/u.test(sourceLabel));
}

export function titleFromBody(body) {
  const line = body.normalize('NFC').trim().split(/[\r\n\u2028\u2029]/u, 1)[0].replace(/\s+/gu, ' ').trimEnd();
  if (line.length <= 120) return line;
  // The API limit counts UTF-16 units. Keep a whole character before the ellipsis.
  return line.slice(0, 119).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

export function sameCaption(title, text) {
  const caption = value => value.replace(/\s+/gu, ' ').trim().replace(/[.!?]$/u, '');
  return caption(title) === caption(text);
}

// Only reformat a complete source list. Unrecognized memory text stays verbatim.
export function splitSources(body) {
  const block = /(?:^|\r?\n)Sources:?\r?\n([\s\S]+)$/iu.exec(body);
  if (!block) return null;
  const sources = [];
  for (const line of block[1].trimEnd().split(/\r?\n/u)) {
    const match = /^[-*]\s+(?:(.*?)\s+)?(https?:\/\/\S+)(?:\s+·\s+(.+))?$/iu.exec(line);
    if (!match || !URL.canParse(match[2])) return null;
    const [, detail, url, title] = match;
    sources.push({ detail, url, title: title || url });
  }
  return { text: body.slice(0, block.index).trimEnd(), sources };
}

// Keep the folder picker and the import endpoint on the same path rules.
// Private revision files belong to the database upgrade, never a bulk import.
export function markdownPath(path) {
  const parts = path.split('/');
  return path.length <= 300 && parts.every(part => part.trim() && !part.trimStart().startsWith('.')) &&
    !/[\\\p{Cc}\p{Cf}]/u.test(path) && /\.md$/iu.test(path) &&
    !/^memrize-[\da-f-]{36}\.md$/iu.test(parts.at(-1));
}
