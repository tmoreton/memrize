import { records } from './file-storage.js';
import { digest } from './security.js';

// A grant can look up its own result after a lost response. The organizer
// replaces pending in the same transaction as the decision and queue removal.
// Store no note text, credentials or undo token. Never treat an acknowledgement
// as permission to read the current note, or pending as proof of a later save.
function key(connection, requestId) {
  return 'save#' + digest(JSON.stringify([connection.profileId, connection.id, requestId]));
}

export async function saveReceipt(store, connection, requestId) {
  const db = records(store, connection.profileId);
  const name = key(connection, requestId);
  let row = await db.read(name);
  if (!row?.pageId) return row;
  const config = await db.read('organizer');
  const queued = config?.enabled && config.queue.some(p => p.id === row.pageId &&
    p.at + config.retentionDays * 86400000 > Date.now());
  if (!queued) {
    // The worker may have finished between these reads. Disabled or expired
    // pages are discarded in bulk without rewriting thousands of receipts.
    row = await db.read(name);
    if (!row?.pageId) return row;
    row.status = 'skipped';
  }
  const { pageId, ...receipt } = row;
  return receipt;
}

export function saveRequest(store, connection, requestId, operation, input) {
  if (!requestId) return;
  const { profileId } = connection;
  const name = key(connection, requestId);
  const fingerprint = digest(JSON.stringify([name, operation, input]));
  // Persist only the bounded method and review category, never the source or model output.
  const row = ({ status, id }) => ({ fingerprint, operation, status,
    ...(status === 'pending' && request.pageId && { pageId: request.pageId }), ...(id && { id }),
    ...(id && request.analysis && { analysis: request.analysis }) });
  const request = {
    delivery: { name, fingerprint },
    async prior() {
      const prior = await saveReceipt(store, connection, requestId);
      if (!prior) return;
      if (prior.fingerprint !== fingerprint) return { status: 'mismatch' };
      return { status: prior.status, ...(prior.id && { id: prior.id }), ...prior.analysis };
    },
    // These must run inside the same transaction as the note or inbox write.
    local(outcome) {
      store.db.prepare('INSERT INTO library(profile_id,key,record) VALUES(?,?,?)')
        .run(profileId, name, JSON.stringify(row(outcome)));
    },
    hosted(outcome) {
      return store.put('LIBRARY#' + profileId + '#' + name, row(outcome));
    },
  };
  return request;
}
