// Project identifiers are local, installation-specific fingerprints. A scope
// never supplies the watcher with a directory, file name or glob to open.
export const providers = ['Codex', 'Claude Code'];
export const projectLimit = 120;
// Bump when older installed helpers should be refreshed, independent of app releases.
export const helperVersion = 4;

// Renewable service credentials have an idle timeout. Short sessions end
// deliberately and should not start with a renewal warning.
export function connectionLifetime(grant, now = Date.now()) {
  if (grant.revokedAt != null) return 'revoked';
  if (grant.expiresAt <= now) return 'expired';
  const warning = 3 * 86400000;
  return grant.authentication !== 'client_credentials' && grant.expiresAt - grant.createdAt > warning &&
    grant.expiresAt - now <= warning ? 'expiring' : 'current';
}

export const processesHistory = config => Boolean(config?.enabled && config.model && config.modelOnly);
export const syncStates = ['starting', 'active', 'paused', 'files_off', 'organizer_off', 'stale', 'retrying', 'model_retry'];

// Shared by the dashboard and MCP. Only return a connection's own check-in,
// never project labels, scope, queue sizes or evidence from other agents.
export function captureHealth({ report, revision, paused, files, requiresFiles, organizer, resumeAtLogin, createdAt, updatedAt }, now = Date.now()) {
  const current = report?.revision === revision && report;
  const stale = now - (current?.at ?? updatedAt ?? createdAt) > 10 * 60000;
  const state = paused ? 'paused' : requiresFiles !== false && !files ? 'files_off'
    : !organizer ? 'organizer_off' : stale ? 'stale' : !current ? 'starting'
    : current.issue === 'model' ? 'model_retry' : current.issue ? 'retrying' : 'active';
  return { state, resumeAtLogin: !!resumeAtLogin,
    ...(current && { lastCheckAt: current.at, updateAvailable: (current.version ?? 1) < helperVersion,
      loginInstalled: !!current.loginInstalled }) };
}
export const validProjectId = value => typeof value === 'string' && /^[a-f0-9]{24}$/u.test(value);
export function validProjects(projects) {
  return Array.isArray(projects) && projects.length <= projectLimit && projects.every(p =>
    p && validProjectId(p.id) && providers.includes(p.provider) && typeof p.name === 'string' &&
    /^[\p{L}\p{M}\p{N} ._()-]{1,48}$/u.test(p.name) && p.name.trim() && Object.keys(p).length === 3)
    && new Set(projects.map(p => p.id)).size === projects.length;
}

export const allThreads = () => Object.fromEntries(providers.map(provider => [provider, { projects: 'all', projectless: true }]));
export const hasThreads = choice => choice.projectless || choice.projects === 'all' || choice.projects.length > 0;
export const includesThread = (choice, project) => project === null ? choice.projectless
  : validProjectId(project) && (choice.projects === 'all' || choice.projects.includes(project));

export function validSelection(scope, projects) {
  return providers.some(provider => hasThreads(scope[provider])) && providers.every(provider => {
    const ids = scope[provider].projects;
    return ids === 'all' || new Set(ids).size === ids.length &&
      ids.every(id => projects.some(p => p.provider === provider && p.id === id));
  });
}
