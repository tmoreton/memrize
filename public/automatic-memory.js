import { connectionLifetime } from './capture-scope.js';

// Drafts live only for this approval. Keep even incomplete project selections
// separate, and apply the saved default only on the first visit to a profile.
export function bindProfileDraft(profiles, picker, create, show) {
  const drafts = new Map();
  function update() {
    const id = picker.value;
    if (!drafts.has(id)) {
      const enabled = profiles.find(p => p.id === id)?.captureDefault !== false;
      drafts.set(id, create(enabled));
    }
    show(drafts.get(id));
  }
  picker.addEventListener('change', update);
  update();
  return () => drafts.get(picker.value);
}

// The saved profile controls processing. Permission to submit a statement
// and the device's sync health are independent of this setting.
export function processingState({ enabled, captureDefault, modelIssue, modelOnly, scheduled }) {
  if (!enabled) return captureDefault ? 'ready' : 'off';
  if (modelIssue) return 'model_retry';
  return modelOnly || scheduled ? 'automatic' : 'manual';
}

export const processingLabels = {
  ready: 'Automatic memory ready', off: 'Automatic memory off', automatic: 'Automatic memory on',
  manual: 'Manual processing', model_retry: 'Could not process messages', unknown: 'Memory status unavailable',
  rules: 'Automatic memory · Rules only',
};

export const syncLabels = { starting: 'Waiting for first sync', active: 'Sync active', paused: 'Chat sync paused',
  stale: 'Sync overdue', retrying: 'Retrying sync', model_retry: 'Retrying extraction',
  files_off: 'File access off', organizer_off: 'Automatic memory off' };

export function connectionStatus({ processing, autoSave }) {
  return !autoSave ? 'Automatic memory off for this agent' : processingLabels[processing ?? 'automatic'];
}

// An approval, a successful read and a recent sync are different signals.
export function profileStatus(connections, now = Date.now()) {
  connections = connections.filter(c => c.id !== 'chatgpt' && ['current', 'expiring'].includes(connectionLifetime(c, now)));
  const managed = connections.filter(c => c.managedCapture);
  const states = managed.map(c => c.health?.state ?? 'unknown');
  const issue = ['stale', 'files_off', 'organizer_off', 'unknown', 'model_retry', 'retrying'].find(s => states.includes(s));
  const active = managed.filter(c => c.health?.state === 'active');
  const waiting = states.includes('starting');
  const hasReads = connections.some(c => c.lastSearchAt || c.lastLookupAt);
  const writable = connections.find(c => c.autoSave && (c.permission === 'write' || c.permission === 'edit'));
  const processing = connections.find(c => c.processing)?.processing;
  if (['off', 'unknown', 'model_retry'].includes(processing)) return { state: processing, label: processingLabels[processing] };
  if (issue) return { state: issue, label: syncLabels[issue] ?? 'Sync status unavailable' };
  if (managed.some(c => connectionLifetime(c, now) === 'expiring')) return { state: 'expiring', label: 'Sync expires soon' };
  if (active.length) {
    const last = Math.max(...active.map(c => c.health.lastCheckAt));
    const minutes = Math.max(0, Math.floor((now - last) / 60000));
    const when = minutes ? minutes + ' min ago' : 'just now';
    return { state: 'active', label: 'Automatic memory active · Checked ' + when +
      (active.length < managed.length ? ' · ' + active.length + ' of ' + managed.length + ' syncing' : '') };
  }
  if (managed.length) return waiting ? { state: 'starting', label: syncLabels.starting }
    : { state: 'paused', label: syncLabels.paused };
  if (!connections.length) return { state: 'empty', label: 'No agents connected' };
  if (!hasReads) return { state: 'waiting', label: 'Awaiting first lookup' };
  if (writable) return { state: 'connected', label: connectionStatus(writable) };
  if (connections.every(c => c.permission === 'read')) return { state: 'connected', label: 'Read-only access' };
  return { state: 'connected', label: 'Automatic memory off for agents' };
}
