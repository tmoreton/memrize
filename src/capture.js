import { newConnectionAutoSave } from './auto-save.js';
import { stableId } from './workspace-records.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { processingState } from '../public/automatic-memory.js';
import { captureHealth, connectionLifetime, processesHistory, projectLimit, validProjectId, validProjects, validSelection } from '../public/capture-scope.js';
import { sensitive } from '../public/history-read.js';
import { organizerAvailable, organizerScheduled, registryChange, runConsolidation } from './consolidation.js';
import { FileError, records } from './file-storage.js';
import { captureByDefault, captureState, captureStatement, commitWatcher, messageCount, organizerState } from './organizer-inbox.js';

export const projectId = z.string().refine(validProjectId);
export const projectCatalog = z.custom(value => validProjects(value) && value.every(p => !sensitive(p.name)));
const choice = z.strictObject({
  projects: z.union([z.literal('all'), z.array(projectId).max(projectLimit)]), projectless: z.boolean(),
});
const scope = z.strictObject({ Codex: choice, 'Claude Code': choice });
export const captureApproval = z.strictObject({ projects: projectCatalog, scope, files: z.boolean(), organizer: z.literal(true),
  resumeAtLogin: z.boolean().optional(),
  includeExisting: z.boolean(), model: z.literal(true) })
  .refine(value => validSelection(value.scope, value.projects), 'Choose at least one project or projectless chats.');
export const captureChange = z.strictObject({ revision: z.uuid(), scope, paused: z.boolean(), includeExisting: z.boolean().default(false) });
const count = z.int().nonnegative();
export const captureReport = z.strictObject({
  action: z.literal('capture-report'), revision: z.uuid(), projects: projectCatalog,
  version: z.int().positive().optional(), loginInstalled: z.boolean().optional(),
  issue: z.enum(['model', 'review', 'sync']).nullable(),
  counts: z.strictObject({ baseline: count, withheld: count, excluded: count, ignored: count, queued: count, duplicates: count }),
});

export function captureAvailable(store) {
  return Boolean((store.db || store.fileStorage) && organizerAvailable(store));
}

// Approval forms only need the preference. Never send inbox content, chat
// scopes or recent activity to a profile picker.
export async function withCaptureDefaults(store, profiles) {
  if (!captureAvailable(store)) return profiles;
  const choices = [];
  for (let i = 0; i < profiles.length; i += 8) {
    const batch = profiles.slice(i, i + 8);
    choices.push(...await Promise.all(batch.map(async profile => {
      const saved = await records(store, profile.id).read('organizer');
      return { ...profile, captureDefault: captureByDefault(saved) };
    })));
  }
  return choices;
}

// Only the signed-in owner's approval can activate the profile Organizer.
// Commit it with the access change, including on retries and concurrent edits.
async function approveOrganizer(store, profileId, now, local, hosted, changes = []) {
  if (!captureAvailable(store)) throw new FileError('Inbox capture is unavailable in this workspace.', 409);
  const db = records(store, profileId);
  const { state, config } = await organizerState(db);
  changes.push(['organizer', { ...config, enabled: true, model: true, modelOnly: true,
    ...(!config.enabled && { enabledAt: now }) }]);
  const extra = store.db ? { local() {
    if (!local()) throw new FileError('This request was already approved.', 409);
  } } : { hosted: [...hosted(), registryChange(store, profileId, true)] };
  await db.commit(state, changes, undefined, undefined, extra);
}

const writableAutoSave = grant => newConnectionAutoSave(grant.permission, grant.autoSave);

export async function approveCapture(store, grant, now, expiresAt, receipt) {
  const { profileId, permission, capture, client, label, id = randomUUID() } = grant;
  if (capture && (grant.session || !['codex', 'claude'].includes(client) || permission !== 'edit' || !writableAutoSave(grant))) {
    throw new FileError('Automatic history capture requires a native connection with memory editing and auto-save.');
  }
  if (!capture && (!grant.modelAutoSave || !writableAutoSave(grant))) throw new FileError('Choose auto-save with write access.');
  // Writable MCP clients can submit statements. Only a native approval
  // explicitly including history receives a watcher scope. File access is separate.
  const changes = capture ? [
    ...(capture.files ? [['access#' + id, { id, permission, createdAt: now }]] : []),
    ['capture#' + id, { client, createdAt: now, since: capture.includeExisting ? 0 : now,
      requiresFiles: false, resumeAtLogin: !!capture.resumeAtLogin,
      revision: randomUUID(), scope: capture.scope, projects: capture.projects }],
  ] : [];
  const remote = !store.db && store.remoteConnectionWrites(grant, grant.hash, now, expiresAt, id, receipt);
  await approveOrganizer(store, profileId, now, () => store.createProjectGrants(profileId, [{ ...grant, id }], now, expiresAt),
    () => remote.changes, changes);
  return remote ? remote.connection : { id, profileId, label, permission, autoSave: true, createdAt: now, expiresAt, revokedAt: null };
}

export function approveProjectSaves(store, profileId, grants, now, expiresAt) {
  if (!grants.some(writableAutoSave)) throw new FileError('Choose auto-save with write access.');
  return approveOrganizer(store, profileId, now, () => store.createProjectGrants(profileId, grants, now, expiresAt),
    () => store.projectGrantWrites(profileId, grants, now, expiresAt));
}

export function approveTabSaves(store, userId, profileId, now) {
  if (!store.db && store.userId !== userId) throw new FileError('Choose a profile in this account.', 403);
  return approveOrganizer(store, profileId, now, () => store.recordChatGPTShare(userId, profileId, now),
    () => store.chatGPTShareWrites(profileId, now));
}

export async function submitAutoSave(store, profile, statement, grant, request) {
  const outcome = await captureStatement(store, profile, statement, grant, request);
  // Other agents have no local watcher. Process one batch after staging.
  // Only acknowledge a final outcome for this exact committed input.
  if (outcome?.status === 'pending' && !grant?.managedCapture) {
    const config = await records(store, profile).read('organizer');
    if (config?.enabled && config.modelOnly) {
      let final;
      await processInbox(store, profile, config, results => { final = results.get(stableId([profile, 'note', statement])); });
      if (final) return final;
    }
  }
  return outcome;
}

async function processInbox(store, profileId, config, report) {
  try {
    const { pending } = await runConsolidation(store, profileId, { report });
    return { pending };
  } catch (error) {
    if (![502, 503].includes(error.status)) return { issue: 'sync' };
    // MCP and tab submissions do not have a watcher report. Show the
    // failure in the Organizer while this batch is still at the front.
    const db = records(store, profileId);
    const { state, config: current } = await organizerState(db);
    if (current.enabled && !current.modelIssue && current.queue[0]?.id === config.queue[0]?.id) {
      current.modelIssue = true;
      await db.commit(state, [['organizer', current]]).catch(error => {
        if (error.status !== 409) throw error;
      });
    }
    return { issue: 'model' };
  }
}

// Share effective access between MCP and the dashboard. The saved permission
// survives a profile pause, but it cannot authorize automatic submissions.
// Never expose project labels, inbox content or another device's activity.
export async function connectionCapture(store, grant, configs = new Map()) {
  const writable = grant.permission === 'write' || grant.permission === 'edit';
  const lifetime = connectionLifetime(grant);
  if (!writable || lifetime === 'expired' || lifetime === 'revoked') return { direct: false };
  const db = records(store, grant.profileId);
  if (!configs.has(grant.profileId)) configs.set(grant.profileId, db.read('organizer'));
  const config = await configs.get(grant.profileId);
  // An untouched legacy connection can still save using local rules.
  const processing = !config ? 'rules' : processingState({
    enabled: config.enabled, modelOnly: config.modelOnly, scheduled: organizerScheduled(store),
    modelIssue: config.modelIssue && config.queue?.length,
  });
  if (!grant.managedCapture) return { processing, direct: !!grant.autoSave && processing !== 'off' };
  const { record, files, direct } = await captureState(db, config ?? {}, grant);
  const health = captureHealth({ ...record, files, paused: !grant.autoSave, organizer: processesHistory(config) });
  return { processing, direct, health };
}

export async function withCaptureHealth(store, connections) {
  const configs = new Map();
  return Promise.all(connections.map(async grant => {
    try {
      const { processing, health } = await connectionCapture(store, grant, configs);
      return processing ? { ...grant, processing, ...(health && { health }) } : grant;
    } catch {
      return { ...grant, processing: 'unknown' }; // Revocation remains available.
    }
  }));
}

export async function ownerCapture(store, userId, profileId, id, change) {
  const grant = store.db ? store.grants(userId).find(g => g.id === id) : await store.remoteConnection(id);
  if (!grant?.managedCapture || grant.profileId !== profileId || ['expired', 'revoked'].includes(connectionLifetime(grant))) {
    throw new FileError('Choose an active capture connection in this profile.', 404);
  }
  const db = records(store, profileId);
  const { state, config } = await organizerState(db);
  const { record, files } = await captureState(db, config, grant);
  if (change) {
    if (change.revision !== record.revision) throw new FileError('Capture settings changed. Reopen capture to try again.', 409);
    if (!validSelection(change.scope, record.projects)) throw new FileError('Choose at least one available project or projectless chats.');
    const now = Date.now();
    const backfill = change.includeExisting || (!grant.autoSave && !change.paused && record.since === 0);
    Object.assign(record, { revision: randomUUID(), updatedAt: now, scope: change.scope, since: backfill ? 0 : now });
    const enabled = !change.paused;
    const extra = store.db ? { local() {
      if (!store.setAutoSave(userId, id, enabled, now)) throw new FileError('This connection is no longer active.', 409);
    } } : { hosted: [store.autoSaveUpdate(id, enabled, now)] };
    await db.commit(state, [['capture#' + id, record]], undefined, undefined, extra);
    grant.autoSave = enabled;
  }
  return { ...record, paused: !grant.autoSave, files, organizer: processesHistory(config),
    scheduled: organizerScheduled(store) };
}

export async function watcherStatus(store, grant, input) {
  if (!grant?.managedCapture) throw new FileError('This connection has no history watcher.', 403);
  const db = records(store, grant.profileId);
  const { state, config } = await organizerState(db);
  const { record, active, since } = await captureState(db, config, grant);
  if (input.action !== 'capture-status' && (!active || record.revision !== input.revision)) {
    throw new FileError('Refresh capture settings.', 409);
  }
  if (input.action === 'capture-process') {
    if (!messageCount(config)) return { pending: 0 };
    // A single bounded batch, including on hosts without the nightly job.
    // No source text, saved note or proposal is returned to the watcher.
    return processInbox(store, grant.profileId, config);
  }
  if (input.action === 'capture-report') {
    // A watcher may announce new choices, never rename or remove a choice
    // already presented to the owner or change what the owner selected.
    const projects = new Map(record.projects.map(p => [p.id, p]));
    for (const p of input.projects) if (!projects.has(p.id) && projects.size < projectLimit) projects.set(p.id, p);
    record.projects = [...projects.values()];
    record.report = { at: Date.now(), revision: record.revision, issue: input.issue, version: input.version ?? 1,
      loginInstalled: !!input.loginInstalled, ...input.counts };
    await commitWatcher(store, db, state, [['capture#' + grant.id, record]], grant);
  }
  return { profileId: grant.profileId, connectionId: grant.id, active, revision: record.revision, since,
    resumeAtLogin: !!record.resumeAtLogin,
    pending: messageCount(config), scope: record.scope };
}
