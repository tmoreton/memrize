import { activeRemoteConnection, matchesSecret, publicConnection } from './remote-connection.js';
import { digest, GRANT_MS, token } from './security.js';

const lifetimeSeconds = 3600;
const maxConcurrentTokens = 64;

export function installation(connection, owner, secret, origin) {
  return {
    connection: publicConnection(connection),
    key: 'mzc_' + owner + '.' + connection.id + '.' + secret,
    setup: { url: origin + '/mcp', tokenEndpoint: origin + '/oauth/token' },
  };
}

function clientCredentials(header) {
  const basic = /^Basic ([a-zA-Z0-9+/]{1,256}={0,2})$/iu.exec(header ?? '');
  if (!basic) return null;
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
  const fields = /^mzc_([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([\w-]{43})$/u.exec(decoded);
  return fields && { owner: fields[1], id: fields[2], secret: fields[3] };
}

// A confidential installation holds one client secret. Only the short-lived, opaque access
// tokens returned here can call MCP. Concurrent workers may need overlapping access tokens.
export async function issueAccessToken(hosted, authorization) {
  const client = clientCredentials(authorization);
  if (!client) return null;
  const store = hosted.store(client.owner);
  const secret = token();
  for (let attempt = 0; attempt < 4; attempt++) {
    const connection = await store.remoteConnection(client.id);
    if (!activeRemoteConnection(connection) || connection.authentication !== 'client_credentials'
      || !matchesSecret(connection.tokenHash, client.secret)) return null;
    const now = Date.now();
    const tokens = (connection.accessTokens ?? []).filter(entry => entry.expiresAt > now);
    if (tokens.length >= maxConcurrentTokens) return { error: 'temporarily_unavailable' };
    tokens.push({ hash: digest(secret), expiresAt: now + lifetimeSeconds * 1000 });
    const updated = await store.renewConnection(connection, tokens, now, now + GRANT_MS);
    if (!updated) continue; // Recheck authorization after a concurrent exchange or revocation.
    return {
      access_token: 'mza_' + client.owner + '.' + client.id + '.' + secret,
      token_type: 'Bearer', expires_in: lifetimeSeconds, scope: updated.permission,
      connection: { id: updated.id, profileId: updated.profileId, permission: updated.permission,
        autoSave: !!updated.autoSave, expiresAt: updated.expiresAt },
    };
  }
  return { error: 'temporarily_unavailable' };
}
