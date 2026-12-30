import { z } from 'zod';
import { projectNamePattern } from './auto-save.js';

const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
const text = (limit) => z.string()
  .transform(value => value.normalize('NFC').trim())
  .pipe(z.string().min(1).max(limit).refine(value => !invisible.test(value), 'Remove invisible control characters.'));

export const id = z.uuid();
export const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const password = z.string().min(12).max(128);
export const secret = z.string().regex(/^[\w-]{43}$/);
export const query = text(200).refine(value => /[\p{L}\p{N}]/u.test(value), 'Enter a word or number.');
export const kind = z.enum(['Note', 'Preference', 'Fact', 'Workflow']);
export const memoryStatus = z.enum(['active', 'pinned', 'archived', 'conflicting', 'superseded']);
export const relationshipType = z.enum(['related_to', 'part_of', 'depends_on', 'supersedes', 'contradicts', 'decided_because']);
export const relationship = z.strictObject({ from: id, to: id, type: relationshipType });
export const graphAction = z.discriminatedUnion('action', [
  relationship.extend({ action: z.enum(['link', 'unlink']) }),
  z.strictObject({ action: z.literal('status'), status: z.enum(['active', 'pinned', 'archived']) }),
]);
export const graphImport = z.strictObject({
  links: z.array(relationship).max(25),
  statuses: z.array(z.strictObject({ id, status: z.enum(['pinned', 'archived']) })).max(25),
}).refine(data => data.links.length + data.statuses.length <= 25, 'Import at most 25 changes at once.');
export const memoryInput = z.strictObject({ title: text(120), body: text(4_000), kind });
export const editInput = memoryInput.extend({ version: z.number().int().positive() });
export const profileInput = z.strictObject({ name: text(40) });
export const grantInput = z.strictObject({ label: text(60), permission: z.enum(['read', 'write', 'edit']),
  autoSave: z.boolean().optional(), modelAutoSave: z.literal(true).optional() });
export const remoteConnectionInput = grantInput.extend({ profileId: id, permission: grantInput.shape.permission.default('read'),
  client: z.enum(['codex', 'claude', 'token', 'service', 'kiro']).optional(), authentication: z.enum(['oauth', 'token', 'client_credentials']).default('oauth') })
  .refine(input => ['service', 'kiro'].includes(input.client) === (input.authentication === 'client_credentials'), 'Choose a supported connection type.')
  .refine(input => input.client !== 'kiro' || (input.permission === 'read' && !input.autoSave && !input.modelAutoSave),
    'Kiro Crew can only look up memories.');

const fields = {
  status: memoryStatus.optional(),
  id, title: z.string().min(1).max(120), kind, source: z.enum(['user', 'agent']),
  sourceLabel: z.string().max(254), createdAt: z.number().int(), updatedAt: z.number().int(),
  version: z.number().int().positive(),
};
export const memoryRecord = z.strictObject({ ...fields, body: z.string().min(1).max(4_000) });
export const memorySummary = z.strictObject({ ...fields, preview: z.string().max(320) });
export const searchInput = z.strictObject({ query, limit: z.number().int().min(1).max(20).default(10) });
export const projectInput = searchInput.extend({ projectId: id.optional() });
export const contextInput = projectInput.extend({
  query: query.optional(),
  projectName: text(60).refine(name => projectNamePattern.test(name), 'Choose a valid project name.').optional(),
  ids: z.array(id).min(1).max(3).refine(ids => new Set(ids).size === ids.length, 'Choose distinct notes.').optional(),
  limit: z.number().int().min(1).max(3).default(3),
  project: z.boolean().default(false),
  forPrompt: z.boolean().optional(),
  session: z.strictObject({
    first: id.optional(),
    recent: z.array(id).max(8),
    active: z.boolean(),
  }).optional(),
}).refine(input => input.ids ? input.projectId && !input.query && !input.projectName : input.query || input.projectName,
  'Provide a query or project name, or use a projectId and note IDs alone.')
  .refine(input => !input.session || (input.forPrompt && input.query && !input.projectId && !input.projectName && !input.ids),
    'Use session hints with an automatic prompt query only.');
export const searchOutput = z.strictObject({ profile: z.object({ id, name: text(40) }), results: z.array(memorySummary).max(20) });

function agentText(value) {
  let cleaned = value.replace(/[\u{E0000}-\u{E007F}\uD800-\uDFFF]/gu, '');
  while (cleaned !== value) {
    value = cleaned;
    cleaned = value.replace(/[\u{E0000}-\u{E007F}\uD800-\uDFFF]/gu, '');
  }
  return cleaned;
}

const agentJsonText = limit => z.string().max(limit).overwrite(agentText);
const agentFields = { id, kind, title: agentJsonText(120), status: memoryStatus.optional() };
export const desktopMemory = z.object({ ...agentFields, body: agentJsonText(4_000) });
export const desktopSearch = z.object({ profile: z.object({ id, name: agentJsonText(40) }), results: z.array(z.object({ ...agentFields, preview: agentJsonText(320) })).max(20) });
export const desktopProfile = z.object({ id, name: agentJsonText(40) });
const linkedMemory = z.object({ ...agentFields, preview: agentJsonText(320) });
export const neighborhood = z.object({
  status: memoryStatus,
  links: z.array(relationship.extend({ memory: linkedMemory })).max(24),
  suggestions: z.array(z.object({ type: relationshipType, memory: linkedMemory, reason: agentJsonText(200) })).max(5),
});
export const relatedOutput = neighborhood.extend({ profile: desktopProfile });
export const projectOutput = z.object({
  profile: desktopProfile,
  results: z.array(linkedMemory).max(20),
  links: z.array(relationship).max(48),
});

export function contextOutput(editable) {
  const note = desktopMemory.extend({ status: memoryStatus,
    ...(editable && { version: z.number().int().positive() }) });
  return projectOutput.extend({ projectId: id.optional(), resolvedProject: agentJsonText(120).optional(),
    clarifyProject: z.boolean().optional(), results: z.array(note).max(3) });
}

export const projectListInput = z.strictObject({
  offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(50).default(30),
});
export const briefInput = z.strictObject({ projectId: id, since: z.int().nonnegative().optional() });
export const projectCreate = z.strictObject({
  name: text(60).refine(name => projectNamePattern.test(name), 'Choose a valid project name.'),
  aliases: z.array(text(60).refine(name => projectNamePattern.test(name), 'Choose a valid project name.')).max(5).default([]),
  description: text(3800),
}).refine(data => data.aliases.join(', ').length <= 120 &&
  new Set([data.name, ...data.aliases].map(s => s.toLowerCase())).size === data.aliases.length + 1,
  'Use distinct names and up to 120 characters of aliases.');
const projectFields = { name: agentJsonText(120), aliases: z.array(agentJsonText(60)).max(5), count: z.int().nonnegative() };
export const projectsOutput = z.object({
  profile: desktopProfile, nextOffset: z.int().nullable(),
  projects: z.array(z.object({ ...projectFields, id, description: agentJsonText(240), version: z.int().positive() })).max(50),
});
const briefNote = z.object({ id, title: agentJsonText(120), version: z.int().positive(), updatedAt: z.int(),
  status: memoryStatus, source: z.enum(['user', 'agent']), preview: agentJsonText(320),
  role: z.enum(['decision', 'next', 'conflict', 'note']) });
export const briefOutput = z.object({
  profile: desktopProfile, ...projectFields, projectId: id, asOf: z.int(), overview: briefNote,
  decisions: z.array(briefNote).max(3), nextSteps: z.array(briefNote).max(3), conflicts: z.array(briefNote).max(3),
  recent: z.array(briefNote).max(3), since: z.int().optional(), changedCount: z.int().nonnegative().optional(),
  changed: z.array(briefNote).max(5).optional(),
});
