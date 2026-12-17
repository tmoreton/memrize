// One-time, read-only import of revisions written by the old local backend.
// Never launch a daemon or consult a copied registry with absolute paths.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const heading = '## Key facts\n';
const end = '\n<!-- end of memory -->\n';

function revision(path, profile, ref) {
  if (![profile, ref].every(id => typeof id === 'string' && uuid.test(id))) throw new Error('Invalid revision ID.');
  let dir = path + '.stash';
  if (!lstatSync(dir).isDirectory()) throw new Error('Invalid revision folder.');
  for (const part of ['profiles', profile, 'local', 'memories']) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid revision folder.');
  }
  const file = join(dir, 'memrize-' + ref + '.md');
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw new Error('Invalid revision file.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
  const start = text.startsWith('# ') ? text.indexOf('\n') + 1 : 0;
  if (!text.startsWith(heading, start) || !text.endsWith(end)) throw new Error('Invalid revision format.');
  const lines = text.slice(start + heading.length, -end.length).split('\n');
  if (lines.some(line => !line.startsWith('> '))) throw new Error('Invalid revision body.');
  return lines.map(line => line.slice(2)).join('\n');
}

function hydrate(path, profile, memory) {
  if (memory.profile_id && memory.profile_id !== profile) throw new Error('Invalid profile.');
  if (memory.stash_ref != null) memory.body = revision(path, profile, memory.stash_ref);
  delete memory.stash_ref;
  const versions = JSON.parse(memory.history);
  if (!Array.isArray(versions)) throw new Error('Invalid revision history.');
  for (const version of versions) {
    if (version.stashRef != null) version.body = revision(path, profile, version.stashRef);
    delete version.stashRef;
  }
  if (![memory, ...versions].every(row => typeof row.body === 'string' && row.body.length)) {
    throw new Error('Missing revision text.');
  }
  memory.history = JSON.stringify(versions);
}

// Called under BEGIN IMMEDIATE before the new keyword index is built. Dropping
// the old column is the completion marker. Any failure rolls back the upgrade.
export function migrateLocalNotes(db, path) {
  const exists = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
  if (exists('memory_fts')) {
    db.exec(`DROP TRIGGER IF EXISTS memory_insert;
      DROP TRIGGER IF EXISTS memory_update;
      DROP TRIGGER IF EXISTS memory_delete;
      DROP TABLE memory_fts;`);
  }
  if (exists('stash_imports')) {
    // Opening an upgraded workspace with an old launcher can recreate the
    // legacy table. Never overwrite a newer cursor with an older copy.
    if (exists('markdown_imports')) {
      db.exec('INSERT INTO markdown_imports SELECT * FROM stash_imports; DROP TABLE stash_imports;');
    } else db.exec('ALTER TABLE stash_imports RENAME TO markdown_imports');
  }
  if (!db.prepare('PRAGMA table_info(memories)').all().some(c => c.name === 'stash_ref')) return;
  db.exec(`DROP TRIGGER IF EXISTS stash_keywords_insert;
    DROP TRIGGER IF EXISTS stash_keywords_update;
    DROP TABLE IF EXISTS stash_keywords;`);
  const update = db.prepare('UPDATE memories SET body = ?, history = ? WHERE id = ?');
  const restore = db.prepare('UPDATE memory_trash SET entry = ? WHERE profile_id = ? AND id = ?');
  try {
    for (const row of db.prepare('SELECT id, profile_id, body, history, stash_ref FROM memories').iterate()) {
      hydrate(path, row.profile_id, row);
      update.run(row.body, row.history, row.id);
    }
    for (const row of db.prepare('SELECT id, profile_id, entry FROM memory_trash').iterate()) {
      const entry = JSON.parse(row.entry);
      hydrate(path, row.profile_id, entry.memory);
      restore.run(JSON.stringify(entry), row.profile_id, row.id);
    }
  } catch {
    throw new Error('Local upgrade stopped. Check the database and its matching .stash folder for missing, unsafe or damaged revisions, then restart.');
  }
  db.exec('ALTER TABLE memories DROP COLUMN stash_ref');
}
