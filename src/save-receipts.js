import { records } from './file-storage.js';
import { digest } from './security.js';

// A grant can look up its own original acknowledgement after a lost response.
// Store no note text, credentials or undo token. Never treat an acknowledgement
// as permission to read the current note, or pending as proof of a later save.
function key(connection, requestId) {
  return 'save#' + digest(JSON.stringify([connection.profileId, connection.id, requestId]));
}

export function saveReceipt(store, connection, requestId) {
  return records(store, connection.profileId).read(key(connection, requestId));
}

export function saveRequest(store, connection, requestId, operation, input) {
  if (!requestId) return;
  const { profileId } = connection;
  const name = key(connection, requestId);
  const fingerprint = digest(JSON.stringify([name, operation, input]));
  // Persist only the bounded method and review category, never the source or model output.
  const row = ({ status, id }) => ({ fingerprint, operation, status, ...(id && { id }),
    ...(id && request.analysis && { analysis: request.analysis }) });
  const request = {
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
