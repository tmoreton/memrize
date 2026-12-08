// Run with AWS credentials for the deployment. Creates an isolated, unmailed Cognito test account.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { AdminCreateUserCommand, AdminDeleteUserCommand,
  CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { accountClient } from '../public/account-client.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [origin, pool, clientId] = process.argv.slice(2);
if (!origin || !pool || !clientId || new URL(origin).protocol !== 'https:') {
  throw new Error('Usage: node scripts/check-hosted.mjs HTTPS_ORIGIN USER_POOL_ID BROWSER_CLIENT_ID');
}
const cognito = new CognitoIdentityProviderClient({ region: pool.split('_')[0] });
const account = { UserPoolId: pool, Username: `smoke-${randomUUID()}@example.invalid` };
const password = 'Mr1!' + randomBytes(24).toString('base64url');
await cognito.send(new AdminCreateUserCommand({ ...account, MessageAction: 'SUPPRESS', TemporaryPassword: password,
  UserAttributes: [{ Name: 'email', Value: account.Username }, { Name: 'email_verified', Value: 'true' }] }));
const cleanup = [];
try {
  let cookie;
  const accounts = accountClient(clientId, 'https://cognito-idp.' + pool.split('_')[0] + '.amazonaws.com', async (url, options) => {
    const response = await fetch(new URL(url, origin), { ...options, headers: { ...options.headers, Origin: origin } });
    if (url === '/api/auth/session') {
      const session = response.headers.getSetCookie().find(value => value.startsWith('__Host-memory-session='));
      assert.match(session ?? '', /; Secure; HttpOnly; SameSite=Lax/u);
      cookie = session.split(';')[0];
    }
    return response;
  });
  const first = await accounts.login(account.Username, password);
  assert.equal(first.ChallengeName, 'NEW_PASSWORD_REQUIRED');
  const chosen = 'Mz9!' + randomBytes(24).toString('base64url');
  await accounts.newPassword(first.ChallengeParameters.USER_ID_FOR_SRP || account.Username, chosen, first.Session);
  const { AuthenticationResult } = await accounts.login(account.Username, chosen);
  await accounts.session(AuthenticationResult.IdToken);
  async function api(path, method = 'GET', body) {
    const response = await fetch(origin + '/api' + path, { method, redirect: 'error',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  const { profiles } = await api('/profiles');
  const work = profiles.find(p => p.name === 'Work');
  assert.ok(work && profiles.some(p => p.name === 'Personal'));
  const path = '/profiles/' + work.id;
  async function agent(permission) {
    const { key, connection } = await api('/remote-connections', 'POST', {
      profileId: work.id, label: 'Smoke ' + permission, permission, authentication: 'token',
    });
    const revoke = () => api('/remote-connections/' + connection.id, 'DELETE');
    cleanup.push(revoke);
    const client = new Client({ name: 'memeriz-live-check', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + key } },
    }));
    cleanup.push(() => client.close());
    return { client, revoke };
  }
  const { client: reader, revoke } = await agent('read');
  const { client: writer } = await agent('edit');
  assert.deepEqual((await reader.listTools()).tools.map(t => t.name), ['search_memory', 'get_memory']);
  const input = { title: 'Shared memory check', body: 'Initial content.', kind: 'Note' };
  const added = await writer.callTool({ name: 'remember', arguments: input });
  const { id, version } = added.structuredContent.memory;
  cleanup.push(() => api(path + '/memories/' + id, 'DELETE'));
  await writer.callTool({ name: 'edit_memory', arguments: { ...input, id, version, body: 'Updated content.' } });
  const read = await reader.callTool({ name: 'get_memory', arguments: { id } });
  assert.equal(read.structuredContent.memory.body, 'Updated content.');
  const found = await reader.callTool({ name: 'search_memory', arguments: { query: 'shared' } });
  assert.equal(found.structuredContent.results[0].id, id);
  const edited = await api(path + '/memories/' + id, 'PATCH', { ...input, version: 2, body: 'Dashboard edit.' });
  assert.equal(edited.memory.version, 3);
  const page = await api(path + '/export');
  assert.equal(page.items.find(m => m.id === id).body, 'Dashboard edit.');
  await revoke();
  await assert.rejects(reader.listTools());
  console.log('Live Cognito login, two agent connections, create, edit, search, export and revocation passed.');
} finally {
  try {
    for (const action of cleanup.reverse()) await action();
  } finally {
    await cognito.send(new AdminDeleteUserCommand(account));
  }
}
