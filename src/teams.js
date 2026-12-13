import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id, email, memoryInput, profileInput, secret } from './contracts.js';
import { digest, token } from './security.js';
import { library } from './files.js';
import { activityKey, indexKey, snapshotKey, teamRecords, workspaceKey } from './team-storage.js';

export class TeamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function check(ok, status, message) {
  if (!ok) throw new TeamError(status, message);
}
function parse(schema, value) {
  const result = schema.safeParse(value);
  check(result.success, 400, 'Check the team request fields and try again.');
  return result.data;
}

const name = profileInput.shape.name.refine(value => !/[\r\n\t]/u.test(value));
const membership = z.strictObject({ role: z.enum(['viewer', 'editor']) });
const note = memoryInput.extend({ kind: z.enum(['Note', 'Decision']) });
const version = z.number().int().positive();
const unavailable = 'Team not found.';
const invalidCode = 'This invitation is invalid, expired, or for another account.';
const stale = 'The workspace changed. Refresh and try again.';
const maxEvents = 100;
const maxFiles = 12;
const maxFileSize = 192 * 1024;
const onlyId = value => id.safeParse(value).success;

function log(items, event) {
  items.unshift({ id: randomUUID(), at: Date.now(), ...event });
  if (items.length > maxEvents) items.pop();
}

// Private operational history is best effort so a logging outage cannot cause
// a successful agent action to be retried. Accept identifiers, never payloads.
export async function recordActivity(store, profileId, { action, connectionId, resourceId } = {}) {
  if (!onlyId(profileId) || typeof action !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/u.test(action)) return false;
  try {
    const userId = store.db ? store.db.prepare('SELECT user_id FROM profiles WHERE id = ?').get(profileId)?.user_id : store.userId;
    if (!userId) return false;
    const db = teamRecords(store);
    for (let retry = 0; retry < 3; retry++) {
      const row = await db.read(activityKey(userId, profileId));
      row.value ??= [];
      log(row.value, { action, ...(onlyId(connectionId) && { connectionId }), ...(onlyId(resourceId) && { resourceId }) });
      if (await db.commit([row])) return true;
    }
  } catch { /* Avoid logging request details or credentials. */ }
  return false;
}

function projection(team, actor) {
  const { id, name, members, notes, files, events } = team;
  const owner = actor.role === 'owner';
  return { id, name, role: actor.role, memberId: actor.id, notes, files, events,
    members: members.map(({ id, alias, role, email }) => ({ id, alias, role, ...(owner && { email }) })),
    ...(owner && { invites: team.invites.map(({ id, email, role, expiresAt }) => ({ id, email, role, expiresAt })) }) };
}

async function updateIndex(db, team, member, remove = false) {
  const row = await db.read(indexKey(member.userId));
  row.value = (row.value ?? []).filter(item => item.id !== team.id);
  if (!remove) {
    check(row.value.length < 20, 409, 'Leave a team before joining another. Each account can join 20 teams.');
    row.value.unshift({ id: team.id, name: team.name, role: member.role });
  } else if (!row.value.length) row.value = undefined;
  return row;
}

async function deleteSnapshot(db, team, file) {
  const row = await db.read(snapshotKey(team.id, file.id));
  return { ...row, value: undefined };
}

// Only the authenticated dashboard calls this router. No profile grants,
// personal memory IDs, file storage keys or account IDs are shared with peers.
export async function teamRequest(store, user, method, parts, body) {
  check(user?.id && user.email && (store.db || store.userId === user.id), 403, 'Sign in to your workspace.');
  const db = teamRecords(store);
  const account = user.email.trim().toLowerCase();
  const [key, section, target, revision] = parts;
  const route = (verb, path, length) => method === verb && section === path && parts.length === length;
  if (method === 'GET' && !parts.length) return { teams: (await db.read(indexKey(user.id))).value ?? [] };
  if (method === 'GET' && parts.length === 2 && key === 'activity') {
    check(onlyId(section) && await store.profile(user.id, section), 404, 'Profile not found.');
    return { events: (await db.read(activityKey(user.id, section))).value ?? [] };
  }
  const create = method === 'POST' && !parts.length;
  const join = method === 'POST' && parts.length === 1 && key === 'join';
  let row, actor;
  const writes = [];
  let code;
  if (create) {
    const input = parse(z.strictObject({ name, alias: name }), body);
    const id = randomUUID();
    actor = { id: randomUUID(), alias: input.alias, userId: user.id, email: account, role: 'owner' };
    row = { key: workspaceKey(id), value: { id, name: input.name, members: [actor], invites: [], notes: [], files: [], events: [] } };
  } else if (join) {
    const input = parse(z.strictObject({ alias: name, code: z.string().trim().length(80) }), body);
    const [teamId, proof] = input.code.split('.');
    check(onlyId(teamId) && secret.safeParse(proof).success, 403, invalidCode);
    row = await db.read(workspaceKey(teamId));
    const invite = row.value?.invites.find(item => item.hash === digest(input.code) && item.email === account && item.expiresAt > Date.now());
    check(invite, 403, invalidCode);
    const { members } = row.value;
    check(!members.some(member => member.userId === user.id || member.email === account), 409, 'Already a member.');
    check(!members.some(member => member.alias.toLowerCase() === input.alias.toLowerCase()), 409, 'Choose a different display name.');
    check(members.length < 24, 409, 'This team has 24 members.');
    row.value.invites = row.value.invites.filter(item => item.email !== account);
    actor = { id: randomUUID(), alias: input.alias, userId: user.id, email: account, role: invite.role };
    members.push(actor);
  } else {
    check(onlyId(key), 404, unavailable);
    row = await db.read(workspaceKey(key));
    actor = row.value?.members.find(member => member.userId === user.id);
    check(actor, 404, unavailable);
  }

  const team = row.value;
  team.invites = team.invites.filter(item => item.expiresAt > Date.now());
  const owner = actor.role === 'owner';
  const event = (action, subject = {}) => log(team.events, { action, actor: actor.alias, memberId: actor.id, ...subject });
  if (create || join) {
    writes.push(await updateIndex(db, team, actor));
    event(create ? 'team.created' : 'member.joined', { role: actor.role });
  } else if (route('GET', undefined, 1)) {
    return { team: projection(team, actor) };
  } else if (route('DELETE', undefined, 1)) {
    check(owner, 403, 'Only the owner can delete a team.');
    writes.push(...await Promise.all(team.members.map(member => updateIndex(db, team, member, true))),
      ...await Promise.all(team.files.map(file => deleteSnapshot(db, team, file))));
    row.value = undefined;
  } else if (section === 'invites') {
    check(owner, 403, 'Only the owner can manage invitations.');
    if (route('POST', 'invites', 2)) {
      const input = parse(membership.extend({ email }), body);
      check(!team.members.some(member => member.email === input.email), 409, 'Already a member.');
      team.invites = team.invites.filter(item => item.email !== input.email);
      check(team.invites.length < 24, 409, 'Cancel an outstanding invitation first.');
      code = team.id + '.' + token();
      const invite = { id: randomUUID(), ...input, hash: digest(code), expiresAt: Date.now() + 48 * 3600_000 };
      team.invites.push(invite);
      event('invite.created', { role: input.role, resourceId: invite.id });
    } else {
      check(route('DELETE', 'invites', 3) && team.invites.some(item => item.id === target), 404, 'Invitation not found.');
      team.invites = team.invites.filter(item => item.id !== target);
      event('invite.revoked', { resourceId: target });
    }
  } else if (section === 'members') {
    const remove = route('DELETE', 'members', 3);
    check(owner || (remove && actor.id === target), 403, 'Only the owner can manage members.');
    const member = team.members.find(item => item.id === target);
    check(member && (remove || route('PATCH', 'members', 3)), 404, 'Member not found.');
    check(member.role !== 'owner', 403, 'The owner must remain on the team.');
    if (remove) {
      team.members = team.members.filter(item => item !== member);
      event(member === actor ? 'member.left' : 'member.removed', { resourceId: target, subject: member.alias });
    } else {
      member.role = parse(membership, body).role;
      event('member.role', { resourceId: target, subject: member.alias, role: member.role });
    }
    writes.push(await updateIndex(db, team, member, remove));
  } else if (route('GET', 'files', 3)) {
    const file = team.files.find(item => item.id === target);
    check(file, 404, 'File not found.');
    const { value } = await db.read(snapshotKey(team.id, file.id));
    check(value, 404, 'File not found.');
    // Membership or the shared copy can change while the bytes are in flight.
    const current = (await db.read(row.key)).value;
    check(current?.members.some(item => item.id === actor.id && item.userId === user.id), 404, unavailable);
    check(current.files.some(item => item.id === file.id), 404, 'File not found.');
    return { file, data: value };
  } else {
    check(actor.role !== 'viewer', 403, 'Ask the team owner for edit access.');
    if (route('POST', 'notes', 2)) {
      const entry = { ...parse(note, body), id: randomUUID(), version: 1, updatedAt: Date.now(), editor: actor.alias };
      team.notes.unshift(entry);
      event('note.created', { resourceId: entry.id });
    } else if (route('PATCH', 'notes', 3) || route('DELETE', 'notes', 4)) {
      const current = team.notes.find(entry => entry.id === target);
      check(current, 404, 'Note not found.');
      const input = method === 'PATCH' && parse(note.extend({ version }), body);
      check(method === 'PATCH' ? input.version === current.version : revision === String(current.version), 409, stale);
      team.notes = team.notes.filter(entry => entry !== current);
      if (input) team.notes.unshift({ ...input, id: current.id, version: current.version + 1, updatedAt: Date.now(), editor: actor.alias });
      event(input ? 'note.edited' : 'note.deleted', { resourceId: current.id });
    } else if (route('POST', 'files', 2)) {
      const input = parse(z.strictObject({ profileId: id, fileId: id, version }), body);
      check(team.files.length < maxFiles, 409, 'Remove a shared file first. Each team can store 12 copies.');
      check(await store.profile(user.id, input.profileId), 404, 'Profile not found.');
      const { file, data, parts } = await library(store, input.profileId).downloadPart(input.fileId, input.version);
      check(parts === 1 && file.size <= maxFileSize && Buffer.byteLength(data, 'base64') === file.size, 413, 'Choose a file up to 192 KiB.');
      const copy = { id: randomUUID(), name: file.name, size: file.size, version: file.version, sharedBy: actor.alias, sharedAt: Date.now() };
      writes.push({ key: snapshotKey(team.id, copy.id), value: data });
      team.files.unshift(copy);
      event('file.shared', { resourceId: copy.id });
    } else if (route('DELETE', 'files', 3)) {
      const file = team.files.find(item => item.id === target);
      check(file, 404, 'File not found.');
      writes.push(await deleteSnapshot(db, team, file));
      team.files = team.files.filter(item => item !== file);
      event('file.deleted', { resourceId: file.id });
    } else throw new TeamError(404, 'Team action not found.');
    check(Buffer.byteLength(JSON.stringify(team.notes)) <= 160 * 1024 && team.notes.length <= 200,
      409, 'This team is full. Shorten a note or remove older notes.');
  }

  check(await db.commit([row, ...writes]), 409, stale);
  if (!row.value || !team.members.includes(actor)) return { team: null };
  return { team: projection(team, actor), ...(code && { code }) };
}
