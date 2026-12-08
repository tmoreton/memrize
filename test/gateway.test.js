import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGatewayHandler } from '../src/gateway.js';
import { hostedAuthentication } from '../src/hosted-auth.js';

const origin = 'https://memory.example.test';
const apiDomain = 'origin.memory.example.test';
const apiId = 'workspace';
const domain = 'https://memory.auth.us-west-2.amazoncognito.com';
const session = '__Host-memory-session=fixture';
const user = { id: '4640d0e0-849d-46d1-a057-a890127313f5', email: 'member@example.test', role: 'member' };
const auth = hostedAuthentication({
  origin, domain, clientId: 'browser', userPoolId: 'us-west-2_fixture', desktopClientId: 'desktop',
});
const handler = createGatewayHandler({
  apiId, apiDomain, hosted: {
    ...auth, publicSignup: true,
    user: request => request.headers.cookie?.split('; ').includes(session) ? user : null,
    store: () => ({
      createProfile: (_userId, name) => ({ name }),
    }),
  },
});

function event(url, { method = 'GET', cookies, body, headers = {} } = {}) {
  const target = new URL(url, origin);
  return {
    version: '2.0',
    rawPath: target.pathname,
    rawQueryString: target.search.slice(1),
    headers: { host: apiDomain, 'x-forwarded-proto': 'https', ...headers },
    requestContext: { apiId, domainName: apiDomain, stage: '$default', http: { method, sourceIp: '192.0.2.1' } },
    cookies,
    body,
    isBase64Encoded: body !== undefined,
  };
}

test('HTTP API requests preserve the workspace login gate and Cognito redirect', async () => {
  const direct = event('/health');
  direct.requestContext.domainName = 'workspace.execute-api.us-west-2.amazonaws.com';
  assert.equal((await handler(direct)).statusCode, 403);

  const unknownApi = event('/api/session', { cookies: [session] });
  unknownApi.requestContext.apiId = 'unrelated';
  assert.equal((await handler(unknownApi)).statusCode, 403);

  const profiles = await handler(event('/api/profiles'));
  assert.equal(profiles.statusCode, 401);
  assert.match(profiles.headers['www-authenticate'], /Workspace/u);
  assert.equal(profiles.headers['cache-control'], 'no-store');

  const agent = await handler(event('/api/agent/profile', { headers: { authorization: 'Bearer invalid' } }));
  assert.equal(agent.statusCode, 401);
  assert.match(agent.headers['www-authenticate'], /Bearer/u);
  const config = await handler(event('/.well-known/memory-workspace'));
  assert.equal(config.statusCode, 200);
  assert.deepEqual(JSON.parse(config.body), { domain, clientId: 'desktop' });
  const landing = await handler(event('/'));
  assert.equal(landing.statusCode, 200);
  assert.match(landing.body, /Create free workspace/u);
  assert.equal((await handler(event('/app'))).headers.location, '/login');
  for (const path of ['/login', '/signup', '/verify-email', '/forgot-password', '/reset-password']) {
    const page = await handler(event(path));
    assert.equal(page.statusCode, 200, path);
    assert.match(page.body, /id="account-form"/u);
    assert.match(page.headers['content-security-policy'], /connect-src 'self' https:\/\/cognito-idp.us-west-2.amazonaws.com/u);
    assert.ok(!page.body.includes('{{'));
  }
  assert.equal((await handler(event('/login', { cookies: [session] }))).headers.location, '/app');
  const login = await handler(event('/auth/managed'));
  const redirect = new URL(login.headers.location);
  assert.equal(redirect.origin, domain);
  assert.equal(redirect.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
  assert.equal(redirect.searchParams.get('code_challenge_method'), 'S256');
  assert.match(login.cookies[0], /^__Host-memory-login=.*; Secure; HttpOnly;/u);

  const callback = await handler(event('/auth/callback?code=ignored&state=incorrect', {
    cookies: [login.cookies[0].split(';')[0]],
  }));
  assert.equal(callback.headers.location, '/signed-out');
  assert.match(callback.cookies[0], /^__Host-memory-login=; .*Max-Age=0$/u);
});

test('HTTP API forwards authenticated cookies and decodes JSON bodies', async () => {
  const signedIn = await handler(event('/api/session', {
    cookies: ['unrelated=fixture', session],
    headers: { host: 'spoofed.example.test', 'x-forwarded-proto': 'http' },
  }));
  assert.equal(signedIn.statusCode, 200);
  assert.deepEqual(JSON.parse(signedIn.body), { user });

  const create = { method: 'POST', cookies: [session], body: Buffer.from('{"name":"Café"}').toString('base64'),
    headers: { origin, 'content-type': 'application/json' } };
  const profile = await handler(event('/api/profiles', create));
  assert.equal(profile.statusCode, 201);
  assert.deepEqual(JSON.parse(profile.body), { profile: { name: 'Café' } });

  const otherOrigin = await handler(event('/api/profiles', {
    ...create, headers: { ...create.headers, origin: 'https://other.example.test' },
  }));
  assert.equal(otherOrigin.statusCode, 403);
});

test('browser session handoff requires same-origin JSON and a valid ID token', async () => {
  const post = { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ idToken: 'invalid' })).toString('base64') };
  assert.equal((await handler(event('/api/auth/session', post))).statusCode, 401);
  assert.equal((await handler(event('/api/auth/session', { ...post, headers: { 'content-type': 'application/json' } }))).statusCode, 403);
  assert.equal((await handler(event('/api/auth/session', { ...post, headers: { origin, 'content-type': 'text/plain' } }))).statusCode, 415);
});

test('regional domain serves its own setup and discovery while existing clients keep their original audience', async () => {
  const regional = 'https://memory.test';
  const setup = address => hostedAuthentication({ origin: address, domain, clientId: 'browser', userPoolId: 'us-west-2_fixture', remoteClientId: 'remote' });
  const serve = createGatewayHandler({ apiDomain, apiId, hosted: setup(origin), publicWorkspace: setup(regional) });
  function at(host, path) {
    const request = event(path, { headers: { host: 'spoofed.test' } });
    request.requestContext.domainName = host;
    return serve(request);
  }
  for (const [host, address] of [[apiDomain, origin], ['memory.test', regional]]) {
    const discovery = await at(host, '/.well-known/oauth-protected-resource/mcp');
    assert.equal(JSON.parse(discovery.body).resource, address + '/mcp');
    const login = await at(host, '/auth/managed');
    assert.equal(new URL(login.headers.location).searchParams.get('redirect_uri'), address + '/auth/callback');
    const installer = await at(host, '/connect.py');
    assert.ok(installer.body.includes('ORIGIN = ' + JSON.stringify(address)));
    assert.equal((await at(host, '/mcp')).statusCode, 401);
  }
  const www = await at('www.memory.test', '/app?next=example');
  assert.equal(www.statusCode, 308);
  assert.equal(www.headers.location, regional + '/app?next=example');
  assert.equal((await at('unknown.test', '/health')).statusCode, 403);
});
