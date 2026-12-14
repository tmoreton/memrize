import { availableCaptureId, candidate, captureId, newConnectionAutoSave, priorCapture, projectAnchor, projectSubject } from './auto-save.js';
import { projectLookup } from './memory-graph.js';
import { sameRevision, trashEntry } from './trash.js';
import { forgottenKey } from './organizer-rules.js';
import { DatabaseSync } from 'node:sqlite';
import { recordReceipt } from './read-history.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { decisionId, DEFAULT_PROFILES, summarizeMemory, snapshot, priorVersions, candidateTerms, lexicalMinimum, searchTerms, rankMemories } from './workspace-records.js';
import { keywordSignatures, signatureGroups, titleSignature } from './keyword-signatures.js';
import { detachNeighbor, graphFields, graphNode, graphPageSize, neighborIds, validGraphChanges } from './graph-storage.js';

const memoryColumns = `m.id, m.title, memory_body(m.profile_id, m.stash_ref, m.body) AS body, m.kind, m.source, m.source_label AS sourceLabel,
  m.created_at AS createdAt, m.updated_at AS updatedAt, m.version, m.graph`;
const grantColumns = `g.id, g.profile_id AS profileId, g.label, g.auto_save AS autoSave, CASE WHEN g.can_edit = 1 THEN 'edit' ELSE g.permission END AS permission, g.created_at AS createdAt,
  g.expires_at AS expiresAt, g.revoked_at AS revokedAt, g.last_search AS lastSearchAt, g.last_lookup AS lastLookupAt, g.last_memory AS lastLookupId, g.sample_search AS sampleSearchAt, g.sample_id AS sampleSearchId`;

function readMemory(row, includeLinks = false, includeVersion = false) {
  if (!row) return row;
  const { graph, ...memory } = row;
  return graph ? { ...memory, ...graphFields(JSON.parse(graph), includeLinks, includeVersion) } : memory;
}

export class Store {
  constructor(path, notes = null) {
    this.notes = notes;
    this.inTransaction = false;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS invitations (
        token_hash TEXT PRIMARY KEY, email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        expires_at INTEGER NOT NULL, used_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS invitations_email ON invitations(email);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT COLLATE NOCASE NOT NULL, created_at INTEGER NOT NULL, UNIQUE (user_id, name)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chatgpt_shares (
        profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
        shared_at INTEGER NOT NULL, last_lookup INTEGER, last_memory TEXT, sample_search INTEGER, sample_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_trash (
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, id TEXT NOT NULL, expires INTEGER NOT NULL,
        entry TEXT NOT NULL, PRIMARY KEY (profile_id, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS trash_expiration ON memory_trash(profile_id, expires);
      CREATE TABLE IF NOT EXISTS library (
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        key TEXT NOT NULL, record TEXT NOT NULL, bytes BLOB,
        PRIMARY KEY (profile_id, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        title TEXT NOT NULL, body TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('Note', 'Preference', 'Fact', 'Workflow')),
        source TEXT NOT NULL CHECK (source IN ('user', 'agent')), source_label TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memories_by_profile ON memories(profile_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS memories_by_profile_id ON memories(profile_id, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title, body, content='memories', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memory_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_update AFTER UPDATE OF title, body ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
        INSERT INTO memory_fts(rowid, title, body) VALUES(new.rowid, new.title, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
      END;
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        label TEXT NOT NULL, permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS consumed_grants (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS revoked_grants (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS stash_imports (
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, id TEXT NOT NULL,
        digest TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (profile_id, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS grants_by_profile ON grants(profile_id, created_at DESC);
    `);
    this.transaction(() => {
      const profileFields = this.db.prepare('PRAGMA table_info(profiles)').all().map(c => c.name);
      if (!profileFields.includes('archived_at')) this.db.exec('ALTER TABLE profiles ADD COLUMN archived_at INTEGER');
      if (!profileFields.includes('trash_days')) this.db.exec('ALTER TABLE profiles ADD COLUMN trash_days INTEGER NOT NULL DEFAULT 30');
      this.db.prepare('DELETE FROM memory_trash WHERE expires <= ?').run(Date.now());
      // Preserve consumed approval IDs and token fingerprints when upgrading older workspaces.
      this.db.exec(`INSERT INTO revoked_grants (id, profile_id, token_hash)
        SELECT id, profile_id, token_hash FROM grants WHERE revoked_at IS NOT NULL;
        DELETE FROM grants WHERE revoked_at IS NOT NULL`);
      if (!this.db.prepare('PRAGMA table_info(memories)').all().some(c => c.name === 'stash_ref')) {
        this.db.exec('ALTER TABLE memories ADD COLUMN stash_ref TEXT');
      }
      if (!this.db.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'agent_setup_pending')) {
        this.db.exec('ALTER TABLE users ADD COLUMN agent_setup_pending INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.db.prepare('PRAGMA table_info(grants)').all().some(c => c.name === 'auto_save')) {
        this.db.exec('ALTER TABLE grants ADD COLUMN auto_save INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.db.prepare('PRAGMA table_info(memories)').all().some(c => c.name === 'auto_receipt')) {
        this.db.exec('ALTER TABLE memories ADD COLUMN auto_receipt TEXT');
      }
      if (!this.db.prepare("PRAGMA table_info(grants)").all().some(column => column.name === 'can_edit')) {
        this.db.exec('ALTER TABLE grants ADD COLUMN can_edit INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.db.prepare('PRAGMA table_info(grants)').all().some(column => column.name === 'last_search')) {
        this.db.exec('ALTER TABLE grants ADD COLUMN last_search INTEGER; ALTER TABLE grants ADD COLUMN last_lookup INTEGER; ALTER TABLE grants ADD COLUMN last_memory TEXT;');
      }
      if (!this.db.prepare('PRAGMA table_info(grants)').all().some(column => column.name === 'sample_search')) {
        this.db.exec('ALTER TABLE grants ADD COLUMN sample_search INTEGER; ALTER TABLE grants ADD COLUMN sample_id TEXT');
      }
      if (!this.db.prepare('PRAGMA table_info(memories)').all().some(column => column.name === 'history')) {
        this.db.exec("ALTER TABLE memories ADD COLUMN history TEXT NOT NULL DEFAULT '[]'; ALTER TABLE memories ADD COLUMN edited_by TEXT;");
      }
      if (!this.db.prepare('PRAGMA table_info(memories)').all().some(column => column.name === 'graph')) {
        this.db.exec('ALTER TABLE memories ADD COLUMN graph TEXT');
      }
    });
    this.db.function('memory_body', (profile, ref, body) => {
      if (!ref) return body;
      if (!this.notes) throw new Error('Open this workspace with its Stash backend.');
      return this.notes.read(profile, ref);
    });
    this.db.function('stash_signatures', (title, body) => JSON.stringify([...keywordSignatures({ title, body })]));
    if (notes) {
      this.upgradeNotes();
      this.indexNotes();
    }
  }

  indexNotes() {
    // Only the current revision contributes hashes. Cascade deletes and
    // trigger updates in the same transaction as the Stash reference.
    this.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS stash_keywords (
        profile_id TEXT NOT NULL, signature INTEGER NOT NULL,
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        PRIMARY KEY (profile_id, signature, memory_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS stash_keywords_by_memory ON stash_keywords(memory_id);
      CREATE TRIGGER IF NOT EXISTS stash_keywords_insert AFTER INSERT ON memories WHEN new.stash_ref IS NOT NULL BEGIN
        INSERT INTO stash_keywords SELECT new.profile_id, value, new.id
          FROM json_each(stash_signatures(new.title, memory_body(new.profile_id, new.stash_ref, new.body)));
      END;
      CREATE TRIGGER IF NOT EXISTS stash_keywords_update AFTER UPDATE OF profile_id, title, stash_ref ON memories BEGIN
        DELETE FROM stash_keywords WHERE memory_id = old.id;
        INSERT INTO stash_keywords SELECT new.profile_id, value, new.id
          FROM json_each(stash_signatures(new.title, memory_body(new.profile_id, new.stash_ref, new.body)))
          WHERE new.stash_ref IS NOT NULL;
      END;
      INSERT INTO stash_keywords SELECT m.profile_id, k.value, m.id FROM memories m
        CROSS JOIN json_each(stash_signatures(m.title, memory_body(m.profile_id, m.stash_ref, m.body))) k
        WHERE m.stash_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM stash_keywords WHERE memory_id = m.id);
    `));
  }

  upgradeNotes() {
    // One revision per transaction. A failed save leaves its original row intact.
    const rows = this.db.prepare('SELECT id FROM memories WHERE stash_ref IS NULL').all();
    for (const { id } of rows) this.transaction(() => {
      const row = this.db.prepare('SELECT profile_id, body, title FROM memories WHERE id = ? AND stash_ref IS NULL').get(id);
      if (row) this.db.prepare("UPDATE memories SET body = '', stash_ref = ? WHERE id = ?").run(this.notes.save(row.profile_id, row.body, row.title), id);
    });
    for (const { id } of this.db.prepare('SELECT id FROM profiles').all()) this.collectNotes(id);
  }

  collectNotes(profile) {
    if (!this.notes) return;
    this.transaction(() => {
      const live = new Set();
      for (const row of this.db.prepare('SELECT stash_ref, history FROM memories WHERE profile_id = ?').iterate(profile)) {
        live.add(row.stash_ref);
        for (const version of JSON.parse(row.history)) if (version.stashRef) live.add(version.stashRef);
      }
      for (const { entry } of this.db.prepare('SELECT entry FROM memory_trash WHERE profile_id = ?').iterate(profile)) {
        const { memory } = JSON.parse(entry);
        live.add(memory.stash_ref);
        for (const version of JSON.parse(memory.history)) if (version.stashRef) live.add(version.stashRef);
      }
      this.notes.sweep(profile, live);
    });
  }

  transaction(body) {
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = body();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally { this.inTransaction = false; }
  }

  close() { this.db.close(); }

  userByEmail(email) {
    return this.db.prepare('SELECT id, email, role, password_hash AS passwordHash FROM users WHERE email = ?').get(email);
  }

  initialInvite(email, hash, now, expiresAt) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) return false;
      this.db.prepare("UPDATE invitations SET used_at = ? WHERE role = 'admin' AND used_at IS NULL").run(now);
      this.insertInvite(email, hash, 'admin', expiresAt);
      return true;
    });
  }

  insertInvite(email, hash, role, expiresAt) {
    this.db.prepare('INSERT INTO invitations (token_hash, email, role, expires_at) VALUES (?, ?, ?, ?)')
      .run(hash, email, role, expiresAt);
  }

  invite(email, hash, now, expiresAt) {
    return this.transaction(() => {
      if (this.userByEmail(email)) return false;
      this.db.prepare('UPDATE invitations SET used_at = ? WHERE email = ? AND used_at IS NULL').run(now, email);
      this.insertInvite(email, hash, 'member', expiresAt);
      return true;
    });
  }

  lookupInvite(hash, now) {
    return this.db.prepare(`SELECT email, role FROM invitations
      WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`).get(hash, now);
  }

  acceptInvite(hash, passwordHash, sessionHash, now, sessionExpires) {
    return this.transaction(() => {
      const invitation = this.lookupInvite(hash, now);
      if (!invitation || this.userByEmail(invitation.email)) return null;
      const user = { id: randomUUID(), email: invitation.email, role: invitation.role };
      this.db.prepare('INSERT INTO users (id, email, role, password_hash, agent_setup_pending) VALUES (?, ?, ?, ?, 1)')
        .run(user.id, user.email, user.role, passwordHash);
      for (const name of DEFAULT_PROFILES) this.createProfile(user.id, name, now);
      this.addSession(user.id, sessionHash, sessionExpires);
      this.db.prepare('UPDATE invitations SET used_at = ? WHERE token_hash = ?').run(now, hash);
      return user;
    });
  }

  addSession(userId, hash, expiresAt) {
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hash, userId, expiresAt);
  }

  session(hash, now) {
    return this.db.prepare(`SELECT u.id, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(hash, now);
  }

  deleteSession(hash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
  }

  profiles(userId, all = false) {
    return this.db.prepare(`SELECT p.id, p.name, p.archived_at AS archivedAt, s.shared_at AS chatgptSharedAt FROM profiles p
      LEFT JOIN chatgpt_shares s ON s.profile_id = p.id WHERE p.user_id = ? AND (? OR p.archived_at IS NULL)
      ORDER BY p.created_at, p.rowid`).all(userId, Number(all))
      .map(({ id, name, archivedAt, chatgptSharedAt }) => ({ id, name, ...(archivedAt && { archivedAt }), ...(chatgptSharedAt && { chatgptSharedAt }) }));
  }

  agentSetupPending(userId) {
    return Boolean(this.db.prepare('SELECT agent_setup_pending FROM users WHERE id = ?').get(userId)?.agent_setup_pending);
  }

  dismissAgentSetup(userId) {
    this.db.prepare('UPDATE users SET agent_setup_pending = 0 WHERE id = ?').run(userId);
  }

  recordChatGPTShare(userId, profileId, now) {
    return this.transaction(() => {
      if (!this.profile(userId, profileId)) return false;
      this.db.prepare(`INSERT INTO chatgpt_shares (profile_id, shared_at) VALUES (?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET shared_at = excluded.shared_at`).run(profileId, now);
      this.dismissAgentSetup(userId);
      return true;
    });
  }

  chatgptShare(profileId) {
    return this.db.prepare(`SELECT shared_at AS sharedAt, last_lookup AS lastLookupAt, last_memory AS lastLookupId,
      sample_search AS sampleSearchAt, sample_id AS sampleSearchId FROM chatgpt_shares WHERE profile_id = ?`).get(profileId);
  }

  profile(userId, profileId, includeShare = false) {
    const profile = this.db.prepare('SELECT id, name FROM profiles WHERE user_id = ? AND id = ? AND archived_at IS NULL').get(userId, profileId);
    if (includeShare && profile) profile.chatgptShare = this.chatgptShare(profileId);
    return profile;
  }

  createProfile(userId, name, now, libraryRows = []) {
    const id = randomUUID();
    const create = () => {
      const result = this.db.prepare(`INSERT INTO profiles (id, user_id, name, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (user_id, name) DO NOTHING`).run(id, userId, name, now);
      if (!result.changes) return null;
      for (const [key, row] of libraryRows) {
        this.db.prepare('INSERT INTO library(profile_id,key,record) VALUES (?,?,?)').run(id, key, JSON.stringify(row));
      }
      return { id, name };
    };
    return this.inTransaction ? create() : this.transaction(create);
  }

  listMemories(profileId, { query, kind, limit, offset, includeEditor = false, includeLinks = false }) {
    const parameters = [profileId];
    let where = 'WHERE m.profile_id = ?';
    if (kind) {
      where += ' AND m.kind = ?';
      parameters.push(kind);
    }
    const columns = memoryColumns + (includeEditor ? ', m.edited_by AS lastEditor' : '');
    let rows;
    if (query) {
      const terms = searchTerms(query);
      if (!terms.length) return { items: [], nextOffset: null };
      // Read only the revisions that can meet lexical coverage, plus exact
      // titles. Keep aliases in one group, even if several of them match.
      const candidates = this.notes ? this.db.prepare(`SELECT ${columns} FROM memories m ${where}
        AND m.id IN (
          SELECT memory_id FROM stash_keywords WHERE profile_id = ? AND signature = ?
          UNION
          SELECT k.memory_id FROM json_each(?) g CROSS JOIN json_each(g.value) v CROSS JOIN stash_keywords k
            WHERE k.profile_id = ? AND k.signature = v.value
            GROUP BY k.memory_id HAVING count(DISTINCT g.key) >= ?
        )`).all(...parameters, profileId, titleSignature(query), JSON.stringify(signatureGroups(terms)), profileId, lexicalMinimum(terms))
        : this.db.prepare(`SELECT ${columns} FROM memories m ${where}
        AND m.rowid IN (SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?)`)
        .all(...parameters, candidateTerms(terms).map(term => `"${term}"*`).join(' OR '));
      rows = rankMemories(candidates.map(row => readMemory(row, true)), terms, query).slice(offset, offset + limit + 1);
    } else {
      rows = this.db.prepare(`SELECT ${columns} FROM memories m ${where}
        ORDER BY m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`).all(...parameters, limit + 1, offset).map(row => readMemory(row, includeLinks));
    }
    const items = rows.slice(0, limit).map(row => summarizeMemory(row, { includeLinks }));
    return { items, nextOffset: rows.length > limit ? offset + limit : null };
  }

  memory(profileId, id, includeEditor = false) {
    const columns = memoryColumns + (includeEditor ? ', m.auto_receipt AS autoReceipt, m.edited_by AS lastEditor' : '');
    const row = this.db.prepare(`SELECT ${columns} FROM memories m WHERE m.profile_id = ? AND m.id = ?`).get(profileId, id);
    return readMemory(row, includeEditor, includeEditor);
  }

  metadataRows(profileId, ids) {
    const get = this.db.prepare('SELECT id, created_at AS createdAt, version, graph FROM memories WHERE profile_id = ? AND id = ?');
    const rows = new Map();
    for (const id of ids) {
      const row = get.get(profileId, id);
      if (row) rows.set(id, readMemory(row, true, true));
    }
    return rows;
  }

  writeGraph(profileId, changes) {
    const save = this.db.prepare('UPDATE memories SET graph = ? WHERE profile_id = ? AND id = ?');
    for (const { id, graphVersion = 0, status, links } of changes) {
      save.run(JSON.stringify({ graphVersion: graphVersion + 1, status, links }), profileId, id);
    }
  }

  updateGraph(profileId, changes, auth) {
    return this.transaction(() => {
      if (auth) {
        const grant = auth.hash && this.grant(auth.hash, Date.now());
        if (grant?.permission !== 'edit' || grant.profileId !== profileId) return false;
      }
      const rows = this.metadataRows(profileId, changes.map(row => row.id));
      if (!validGraphChanges(changes, rows)) return false;
      this.writeGraph(profileId, changes);
      return true;
    });
  }

  createMemory(profileId, input, source, sourceLabel, now, id = randomUUID()) {
    const save = () => {
      const ref = this.notes?.save(profileId, input.body, input.title) ?? null;
      this.db.prepare(`INSERT INTO memories (id, profile_id, title, body, kind, source, source_label, created_at, updated_at, stash_ref)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, profileId, input.title, ref ? '' : input.body, input.kind, source, sourceLabel, now, now, ref);
      return this.memory(profileId, id);
    };
    return this.inTransaction ? save() : this.transaction(save);
  }

  graphPage(profileId, after) {
    const rows = this.db.prepare(`SELECT id, title, kind, updated_at AS updatedAt, graph,
      source, source_label AS sourceLabel, version FROM memories
      WHERE profile_id = ? AND id > ? ORDER BY id LIMIT ?`).all(profileId, after || '', graphPageSize + 1);
    const items = rows.slice(0, graphPageSize).map(row => graphNode(readMemory(row, true)));
    return { items, next: rows.length > items.length ? items.at(-1).id : null };
  }

  exportPage(profileId, after) {
    const rows = this.db.prepare(`SELECT ${memoryColumns} FROM memories m
      WHERE m.profile_id = ? AND m.id > ? ORDER BY m.id LIMIT 51`).all(profileId, after || '');
    const items = rows.slice(0, 50).map(row => readMemory(row, true));
    return { items, next: rows.length > items.length ? items.at(-1).id : null };
  }

  organizerRows(profileId) {
    return this.db.prepare(`SELECT ${memoryColumns} FROM memories m WHERE m.profile_id = ?`)
      .all(profileId).map(row => readMemory(row, true, true));
  }

  editAgentMemory(hash, id, input) {
    return this.transaction(() => {
      const grant = this.grant(hash, Date.now());
      return grant?.permission === 'edit' ? this.editMemory(grant.profileId, id, input, Date.now(), grant.label) : null;
    });
  }

  createAgentMemory(hash, { deduplicate, ...input }, request) {
    // Check the grant and insert under the same SQLite write lock.
    return this.transaction(() => {
      const now = Date.now();
      const grant = this.grant(hash, now);
      if (!['write', 'edit'].includes(grant?.permission)) return null;
      const id = deduplicate ? decisionId(grant.profileId, input) : randomUUID();
      const prior = deduplicate && this.memory(grant.profileId, id);
      if (prior && prior.body.toLowerCase() !== input.body.toLowerCase()) return null;
      request?.local({ status: prior ? 'duplicate' : 'saved', id });
      if (prior) return prior;
      return this.createMemory(grant.profileId, input, 'agent', grant.label, now, id);
    });
  }

  history(profileId, id) {
    const row = this.db.prepare(`SELECT ${memoryColumns}, m.history, m.edited_by AS editor FROM memories m
      WHERE m.profile_id = ? AND m.id = ?`).get(profileId, id);
    return row && [snapshot(row, row.editor), ...JSON.parse(row.history).map(version => {
      const { stashRef, ...prior } = version;
      return stashRef ? { ...prior, body: this.notes.read(profileId, stashRef) } : prior;
    })];
  }

  editMemory(profileId, id, input, now, editor) {
    const save = () => {
      const row = this.db.prepare('SELECT * FROM memories WHERE profile_id = ? AND id = ? AND version = ?').get(profileId, id, input.version);
      if (!row) return null;
      const previous = snapshot({ ...row, sourceLabel: row.source_label, updatedAt: row.updated_at }, row.edited_by);
      if (row.stash_ref) { delete previous.body; previous.stashRef = row.stash_ref; }
      const ref = this.notes?.save(profileId, input.body, input.title) ?? null;
      this.db.prepare(`UPDATE memories SET title = ?, body = ?, kind = ?, updated_at = ?, version = version + 1,
        history = ?, edited_by = ?, stash_ref = ? WHERE profile_id = ? AND id = ?`)
        .run(input.title, ref ? '' : input.body, input.kind, now, JSON.stringify(priorVersions(JSON.parse(row.history), previous)), editor ?? null, ref, profileId, id);
      return this.memory(profileId, id);
    };
    return this.inTransaction ? save() : this.transaction(save);
  }

  stashCursor(profile, id) {
    return this.db.prepare('SELECT digest, version FROM stash_imports WHERE profile_id = ? AND id = ?').get(profile, id);
  }

  writeStashNote(profile, id, input, editor, now, digest, previous) {
    return this.transaction(() => {
      if (this.stashCursor(profile, id)?.version !== previous?.version) return false;
      if (previous) {
        if (!this.editMemory(profile, id, { ...input, version: previous.version }, now, editor)) return false;
      } else {
        if (this.memory(profile, id)) return false;
        this.createMemory(profile, input, 'user', editor, now, id);
      }
      this.db.prepare('INSERT OR REPLACE INTO stash_imports VALUES (?, ?, ?, ?)').run(profile, id, digest, (previous?.version ?? 0) + 1);
      return true;
    });
  }

  importMapping(profileId, items) {
    const match = this.db.prepare(`SELECT id FROM memories WHERE profile_id = ? AND kind = ? AND title = ?
      AND memory_body(profile_id, stash_ref, body) = ? ORDER BY id LIMIT 1`);
    return items.map(item => match.get(profileId, item.kind, item.title, item.body)?.id ?? null);
  }

  importMemories(profileId, items, preview, actor, now) {
    return this.transaction(() => {
      const exists = this.db.prepare('SELECT 1 FROM memories WHERE profile_id = ? AND kind = ? AND title = ? AND memory_body(profile_id, stash_ref, body) = ? LIMIT 1');
      let added = 0;
      for (const item of items) {
        if (exists.get(profileId, item.kind, item.title, item.body)) continue;
        if (!preview) this.createMemory(profileId, item, 'user', actor, now);
        added++;
      }
      return added;
    });
  }

  recordRead(connectionId, profileId, memoryId, sampleId, matches) {
    const now = Date.now();
    if (!this.db.prepare('SELECT id FROM profiles WHERE id = ? AND archived_at IS NULL').get(profileId)) return false;
    const receipt = () => recordReceipt(this, profileId, connectionId, memoryId, sampleId, matches, now);
    if (connectionId === 'chatgpt') {
      if (!memoryId && !sampleId) return Boolean(matches && this.chatgptShare(profileId)) && receipt();
      const update = memoryId ? 'last_lookup = ?, last_memory = ?' : 'sample_search = ?, sample_id = ?';
      return this.db.prepare(`UPDATE chatgpt_shares SET ${update} WHERE profile_id = ?`).run(now, memoryId || sampleId, profileId).changes > 0 && receipt();
    }
    const update = memoryId ? 'last_lookup = ?, last_memory = ?' : sampleId ? 'last_search = ?, sample_search = ?, sample_id = ?' : 'last_search = ?';
    const args = memoryId ? [now, memoryId] : sampleId ? [now, now, sampleId] : [now];
    return this.db.prepare(`UPDATE grants SET ${update} WHERE id = ? AND profile_id = ? AND revoked_at IS NULL AND expires_at > ?`)
      .run(...args, connectionId, profileId, now).changes > 0 && receipt();
  }

  setAutoSave(userId, id, enabled, now) {
    return this.db.prepare(`UPDATE grants SET auto_save = ? WHERE id = ? AND permission = 'write' AND revoked_at IS NULL
      AND expires_at > ? AND profile_id IN (SELECT id FROM profiles WHERE user_id = ?)`).run(Number(enabled), id, now, userId).changes > 0;
  }

  autoSave(profileId, statement, label, connection, request) {
    return this.transaction(() => {
      const entry = candidate(statement);
      let editor = false;
      if (connection) {
        const active = this.db.prepare(`SELECT label, can_edit FROM grants WHERE id = ? AND profile_id = ? AND permission = 'write'
          AND auto_save = 1 AND revoked_at IS NULL AND expires_at > ?
          AND profile_id IN (SELECT id FROM profiles WHERE archived_at IS NULL)`).get(connection.id, profileId, Date.now());
        if (!active) return null;
        label = active.label;
        editor = active.can_edit && connection.permission === 'edit' && connection.profileId === profileId && connection.autoSave;
      }
      const finish = result => {
        request?.local(result);
        return result;
      };
      if (!entry || (entry.projectType && !editor)) return finish({ status: 'skipped' });
      const primary = captureId(profileId, entry);
      const rows = this.db.prepare(`SELECT id, title, memory_body(profile_id, stash_ref, body) AS body,
        json_extract(graph, '$.status') AS status FROM memories WHERE profile_id = ?`).iterate(profileId);
      const starts = [];
      const subject = entry.projectType && entry.projectType !== 'start' && projectSubject(entry.projectName);
      const prior = priorCapture(entry, rows, primary, subject ? (row, previous) => {
        if (previous?.subject === subject && starts.length < 2) starts.push(row);
      } : undefined);
      if (prior) return finish(prior);
      const occupied = this.db.prepare('SELECT 1 FROM memories WHERE id = ?');
      const id = availableCaptureId(primary, key => occupied.get(key));
      let anchor;
      if (entry.projectType) {
        const lookup = projectLookup(entry.projectName);
        const named = lookup.resolve(lookup.search(this, profileId));
        if (entry.projectType === 'start') {
          if (named !== undefined || id !== primary) return finish({ status: 'skipped' });
        } else {
          const start = projectAnchor(profileId, entry, starts);
          if (!start || named !== start.id) return finish({ status: 'skipped' });
          anchor = this.metadataRows(profileId, [start.id]).get(start.id);
          if (!anchor || anchor.links?.length >= 24) return finish({ status: 'skipped' });
        }
      }
      const receipt = randomUUID();
      this.createMemory(profileId, entry.input, 'agent', label, Date.now(), id);
      if (anchor) {
        const edge = { from: id, to: anchor.id, type: 'part_of' };
        this.writeGraph(profileId, [
          { ...anchor, status: anchor.status ?? 'active', links: [...(anchor.links ?? []), edge] },
          { id, status: 'active', links: [edge] },
        ]);
      }
      this.db.prepare('UPDATE memories SET auto_receipt = ? WHERE id = ?').run(receipt, id);
      return finish({ status: 'saved', id, receipt });
    });
  }

  undoCapture(profileId, id, receipt) {
    return !!receipt && this.deleteMemory(profileId, id, receipt);
  }

  deleteMemory(profileId, id, receipt, removal) {
    const deleted = this.transaction(() => {
      const row = this.metadataRows(profileId, [id]).get(id);
      if (!row || (removal && !sameRevision(row, removal.expected))) return false;
      const body = this.notes ? this.memory(profileId, id).body
        : this.db.prepare('SELECT body FROM memories WHERE profile_id=? AND id=?').get(profileId, id).body;
      let entry;
      if (removal?.days) {
        const raw = this.db.prepare('SELECT * FROM memories WHERE profile_id = ? AND id = ?').get(profileId, id);
        const peers = this.metadataRows(profileId, neighborIds(row));
        entry = trashEntry({ ...raw, ...row }, [...peers.values()], removal.days);
        this.db.prepare('INSERT INTO memory_trash VALUES (?, ?, ?, ?)').run(profileId, entry.id, entry.expiresAt, JSON.stringify(entry));
      }
      const result = receipt
        ? this.db.prepare('DELETE FROM memories WHERE profile_id = ? AND id = ? AND version = 1 AND auto_receipt = ?').run(profileId, id, receipt)
        : this.db.prepare('DELETE FROM memories WHERE profile_id = ? AND id = ?').run(profileId, id);
      if (!result.changes) return false;
      if (body) this.db.prepare('INSERT OR IGNORE INTO library(profile_id,key,record) VALUES(?,?,?)')
        .run(profileId, forgottenKey(profileId, body), '{}');
      if (row.links?.length) {
        const neighbors = this.metadataRows(profileId, neighborIds(row));
        this.writeGraph(profileId, [...neighbors.values()].map(peer => detachNeighbor(peer, id)));
      }
      return entry ?? true;
    });
    if (deleted) this.collectNotes(profileId);
    return deleted;
  }

  createGrant(profileId, { label, permission, autoSave: requested }, hash, now, expiresAt) {
    const id = randomUUID();
    const autoSave = newConnectionAutoSave(permission, requested);
    this.createProjectGrants(profileId, [{ id, label, permission, hash, autoSave }], now, expiresAt);
    return { id, profileId, label, permission, autoSave, createdAt: now, expiresAt, revokedAt: null };
  }

  createProjectGrants(profileId, grants, now, expiresAt) {
    return this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO grants (id, profile_id, label, permission, token_hash, created_at, expires_at, can_edit, auto_save)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { id, hash } of grants) {
        if (this.db.prepare(`SELECT 1 FROM grants WHERE id = ? OR token_hash = ?
          UNION ALL SELECT 1 FROM revoked_grants WHERE id = ? OR token_hash = ?
          UNION ALL SELECT 1 FROM consumed_grants WHERE id = ? OR token_hash = ?`).get(id, hash, id, hash, id, hash)) return false;
      }
      for (const { id, label, permission, hash, autoSave } of grants) {
        insert.run(id, profileId, label, permission === 'edit' ? 'write' : permission, hash, now, expiresAt, Number(permission === 'edit'), Number(newConnectionAutoSave(permission, autoSave)));
      }
      this.db.prepare('UPDATE users SET agent_setup_pending = 0 WHERE id = (SELECT user_id FROM profiles WHERE id = ?)').run(profileId);
      return true;
    });
  }

  grants(userId) {
    return this.db.prepare(`SELECT ${grantColumns}, p.name AS profileName FROM grants g
      JOIN profiles p ON p.id = g.profile_id WHERE p.user_id = ? AND g.revoked_at IS NULL
      ORDER BY g.created_at DESC, g.rowid DESC`).all(userId);
  }

  grant(hash, now) {
    return this.db.prepare(`SELECT ${grantColumns}, p.user_id AS userId, p.name AS profileName FROM grants g JOIN profiles p ON p.id = g.profile_id
      WHERE g.token_hash = ? AND p.archived_at IS NULL AND g.revoked_at IS NULL AND g.expires_at > ?`).get(hash, now);
  }

  revokeGrant(userId, id) {
    return this.transaction(() => {
      const grant = this.db.prepare(`DELETE FROM grants WHERE id = ?
        AND profile_id IN (SELECT id FROM profiles WHERE user_id = ?) RETURNING profile_id, token_hash`).get(id, userId);
      if (!grant) return !!this.db.prepare(`SELECT 1 FROM revoked_grants r JOIN profiles p ON p.id = r.profile_id
        WHERE r.id = ? AND p.user_id = ?`).get(id, userId);
      this.db.prepare('INSERT INTO revoked_grants (id, profile_id, token_hash) VALUES (?, ?, ?)').run(id, grant.profile_id, grant.token_hash);
      return true;
    });
  }
}
