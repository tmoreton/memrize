import { z } from 'zod';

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
export const memoryInput = z.strictObject({ title: text(120), body: text(4_000), kind });
export const editInput = memoryInput.extend({ version: z.number().int().positive() });
export const profileInput = z.strictObject({ name: text(40) });
export const grantInput = z.strictObject({ label: text(60), permission: z.enum(['read', 'write', 'edit']), autoSave: z.boolean().optional() });
export const remoteConnectionInput = grantInput.extend({ profileId: id, permission: grantInput.shape.permission.default('read'),
  client: z.enum(['codex', 'claude', 'token', 'service']).optional(), authentication: z.enum(['oauth', 'token', 'client_credentials']).default('oauth') })
  .refine(input => (input.client === 'service') === (input.authentication === 'client_credentials'), 'Choose a supported connection type.');

const fields = {
  id, title: z.string().min(1).max(120), kind, source: z.enum(['user', 'agent']),
  sourceLabel: z.string().max(254), createdAt: z.number().int(), updatedAt: z.number().int(),
  version: z.number().int().positive(),
};
export const memoryRecord = z.strictObject({ ...fields, body: z.string().min(1).max(4_000) });
export const memorySummary = z.strictObject({ ...fields, preview: z.string().max(320) });
export const searchInput = z.strictObject({ query, limit: z.number().int().min(1).max(20).default(10) });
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
const agentFields = { id, kind, title: agentJsonText(120) };
export const desktopMemory = z.object({ ...agentFields, body: agentJsonText(4_000) });
export const desktopSearch = z.object({ profile: z.object({ id, name: agentJsonText(40) }), results: z.array(z.object({ ...agentFields, preview: agentJsonText(320) })).max(20) });
export const desktopProfile = z.object({ id, name: agentJsonText(40) });
