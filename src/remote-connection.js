import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { digest } from './security.js';

export const remoteMcpPath = '/mcp';
export const remoteMetadataPath = '/.well-known/oauth-protected-resource/mcp';

export function codexCallbackId(origin) {
  // Codex binds a public OAuth client's callback to the complete server URL.
  return createHash('sha256').update(new URL(remoteMcpPath, origin).href)
    .digest().subarray(0, 9).toString('base64url');
}

export function publicConnection({ id, profileId, label, project, client, autoSave, managedCapture, permission = 'read', authentication = 'oauth', createdAt, expiresAt, revokedAt, lastSearchAt, sampleSearchAt, sampleSearchId, lastLookupAt, lastLookupId, renewedAt, legacyExpiresAt, deviceHashes }) {
  return { id, profileId, label, ...(client && { client }), ...(autoSave && { autoSave: true }), ...(project ? { project: true } : {}),
    ...(managedCapture && { managedCapture: true }),
    ...(authentication === 'client_credentials' && { renewedAt, legacyExpiresAt }),
    ...(client === 'token' && authentication === 'token' && !project && !deviceHashes && { canEnableRenewal: true }),
    permission, authentication, createdAt, expiresAt, lastSearchAt, sampleSearchAt, sampleSearchId, lastLookupAt, lastLookupId, revokedAt: revokedAt ?? null };
}

export function matchesSecret(hash, secret) {
  return /^[a-f0-9]{64}$/u.test(hash) && timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(digest(secret), 'hex'));
}

export function activeRemoteConnection(connection) {
  return connection && connection.revokedAt == null && Number.isSafeInteger(connection.expiresAt)
    && connection.expiresAt > Date.now() && /^[a-f0-9]{64}$/u.test(connection.tokenHash);
}

// This reference selects a connection only after its owner signs in with the remote OAuth client.
// It can be reissued without storing or revealing the original agent credential.
export function setupReference(connection) {
  const signature = createHmac('sha256', Buffer.from(connection.tokenHash, 'hex'))
    .update('memeriz:oauth-setup:v1:' + connection.id).digest('base64url');
  return `setup1.${connection.id}.${signature}`;
}

export async function authorizedRemoteConnection(store, value, authentication) {
  const match = /^(setup1\.)?([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([\w-]{43})$/u.exec(value ?? '');
  if (!match || (match[1] && authentication !== 'oauth')) return null;
  const connection = await store.remoteConnection(match[2]);
  if (!activeRemoteConnection(connection)) return null;
  if (connection.authentication === 'client_credentials') {
    // Never accept the installation secret, a setup reference or a device as an access token.
    if (authentication === 'access' && connection.accessTokens?.some(entry =>
      entry.expiresAt > Date.now() && matchesSecret(entry.hash, match[3]))) return connection;
    // An upgrade cannot extend the lifetime of the original bearer.
    return authentication === 'token' && connection.legacyExpiresAt > Date.now()
      && matchesSecret(connection.legacyTokenHash, match[3]) ? connection : null;
  }
  if (match[1]) return timingSafeEqual(Buffer.from(setupReference(connection)), Buffer.from(value)) ? connection : null;
  if (authentication === 'device') return connection.deviceHashes?.has(digest(match[3])) ? connection : null;
  if ((connection.authentication ?? 'oauth') !== authentication) return null;
  return matchesSecret(connection.tokenHash, match[3]) ? connection : null;
}
