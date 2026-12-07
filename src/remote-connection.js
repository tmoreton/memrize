import { createHash, timingSafeEqual } from 'node:crypto';
import { digest } from './security.js';

export const remoteMcpPath = '/mcp';
export const remoteMetadataPath = '/.well-known/oauth-protected-resource/mcp';

export function codexCallbackId(origin) {
  // Codex binds a public OAuth client's callback to the complete server URL.
  return createHash('sha256').update(new URL(remoteMcpPath, origin).href)
    .digest().subarray(0, 9).toString('base64url');
}

export function publicConnection({ id, profileId, label, permission = 'read', authentication = 'oauth', createdAt, expiresAt, revokedAt }) {
  return { id, profileId, label, permission, authentication, createdAt, expiresAt, revokedAt: revokedAt ?? null };
}

export async function authorizedRemoteConnection(store, value) {
  const match = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([\w-]{43})$/u.exec(value ?? '');
  if (!match) return null;
  // The caller opens this store under the verified Cognito subject.
  const connection = await store.remoteConnection(match[1]);
  if (!connection || connection.revokedAt != null || !Number.isSafeInteger(connection.expiresAt)
      || connection.expiresAt <= Date.now()
      || !/^[a-f0-9]{64}$/u.test(connection.tokenHash)) return null;
  return timingSafeEqual(Buffer.from(digest(match[2]), 'hex'), Buffer.from(connection.tokenHash, 'hex'))
    ? connection : null;
}
