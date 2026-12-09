export function skillRows(pins, query) {
  const groups = new Map();
  for (const pin of pins) {
    if (!groups.has(pin.name)) groups.set(pin.name, []);
    groups.get(pin.name).push(pin);
  }
  const rows = [];
  const terms = query.toLowerCase().split(/\s+/u);
  for (const [name, versions] of groups) {
    versions.sort((a, b) => b.updatedAt - a.updatedAt || a.version.localeCompare(b.version));
    const selected = versions.find(pin => terms.every(term => (name + ' ' + pin.version).includes(term)));
    if (selected) rows.push({ title: name, kind: 'Skill', versions, selected, updatedAt: selected.updatedAt });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

function encode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function encodeSkillText(text) {
  return encode(new TextEncoder().encode(text));
}

export function skillFromText(name, description, instructions) {
  name = name.trim();
  if (!description.trim() || !instructions.trim()) throw new Error('Enter a description and instructions for the skill.');
  const markdown = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trim()}\n`;
  return { name, files: [{ path: 'SKILL.md', data: encodeSkillText(markdown) }] };
}

export async function skillFromFolder(selection) {
  const files = Array.from(selection).filter(f => f.name !== '.DS_Store');
  if (!files.length || files.length > 64 || files.reduce((sum, f) => sum + f.size, 0) > 192 * 1024) {
    throw new Error('Choose a folder with SKILL.md, up to 64 files and 192 KiB.');
  }
  return { name: files[0].webkitRelativePath.split('/')[0],
    files: await Promise.all(files.map(async f => ({
      path: f.webkitRelativePath.split('/').slice(1).join('/'), data: encode(new Uint8Array(await f.arrayBuffer())),
    }))) };
}

export function decodeSkillFile(file) {
  const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
  let text = null;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(decoded)) text = decoded;
  } catch { /* Offer the original bytes for binary assets. */ }
  return { bytes, text };
}
